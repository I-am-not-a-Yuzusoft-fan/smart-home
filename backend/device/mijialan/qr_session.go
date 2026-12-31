package mijialan

import (
	"context"
	"errors"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
)

// QRSessionStatus 表示扫码会话状态。
type QRSessionStatus string

const (
	QRStatusPending QRSessionStatus = "pending"
	QRStatusReady   QRSessionStatus = "ready"
	QRStatusExpired QRSessionStatus = "expired"
	QRStatusFailed  QRSessionStatus = "failed"
)

var (
	ErrQRSessionNotFound  = errors.New("扫码会话不存在或已失效")
	ErrQRSessionForbidden = errors.New("无权访问该扫码会话")
	ErrQRSessionNotReady  = errors.New("扫码会话尚未完成授权")
	ErrQRSessionBusy      = errors.New("此扫码会话正在绑定设备，请稍后重试")
	ErrQRDeviceNotFound   = errors.New("所选设备不在本次扫码结果中")
	ErrQRInvalidRegion    = errors.New("不支持的米家云区域")
)

var validRegions = map[string]bool{
	"cn": true,
	"sg": true,
	"us": true,
	"de": true,
	"ru": true,
}

// SafeCloudDevice 是返回给前端的脱敏设备元数据，绝不包含 token。
type SafeCloudDevice struct {
	DeviceID string        `json:"deviceId"`
	Name     string        `json:"name"`
	Model    string        `json:"model"`
	IP       string        `json:"ip"`
	Online   bool          `json:"online"`
	IsLight  bool          `json:"isLight"`
	Profile  DeviceProfile `json:"profile"`
}

// QRSessionSnapshot 是返回给前端的扫码会话状态快照（不含任何凭据）。
type QRSessionSnapshot struct {
	SessionID      string            `json:"sessionId"`
	Region         string            `json:"region"`
	Status         QRSessionStatus   `json:"status"`
	QRImageDataURL string            `json:"qrImageDataUrl,omitempty"`
	ExpiresAt      time.Time         `json:"expiresAt"`
	Message        string            `json:"message,omitempty"`
	Devices        []SafeCloudDevice `json:"devices,omitempty"`
}

type qrSession struct {
	id             string
	ownerUserID    string
	region         string
	qrImageDataURL string
	expiresAt      time.Time
	status         QRSessionStatus
	message        string
	devices        []CloudDevice
	cloudSession   *CloudSession
	claimed        bool
	cancel         context.CancelFunc
}

// QRSessionManager 在进程内存中管理一次性米家扫码会话，不落盘任何小米账号凭据。
type QRSessionManager struct {
	client   MijiaCloudClient
	mu       sync.Mutex
	sessions map[string]*qrSession
}

// NewQRSessionManager 构造米家扫码会话管理器。
func NewQRSessionManager(client MijiaCloudClient) *QRSessionManager {
	return &QRSessionManager{
		client:   client,
		sessions: make(map[string]*qrSession),
	}
}

// CreateSession 发起一次新的扫码登录会话并在后台等待手机米家 App 确认。
func (m *QRSessionManager) CreateSession(ctx context.Context, ownerUserID, region string) (QRSessionSnapshot, error) {
	if m == nil || m.client == nil {
		return QRSessionSnapshot{}, errors.New("米家扫码服务未初始化")
	}
	region = strings.ToLower(strings.TrimSpace(region))
	if region == "" {
		region = "cn"
	}
	if !validRegions[region] {
		return QRSessionSnapshot{}, ErrQRInvalidRegion
	}

	init, err := m.client.StartQRLogin(ctx)
	if err != nil {
		return QRSessionSnapshot{}, err
	}
	expiresAt := init.ExpiresAt
	if expiresAt.IsZero() {
		expiresAt = time.Now().Add(3 * time.Minute)
	}

	waitCtx, cancel := context.WithDeadline(context.Background(), expiresAt)
	sess := &qrSession{
		id:             uuid.NewString(),
		ownerUserID:    ownerUserID,
		region:         region,
		qrImageDataURL: init.QRImageDataURL,
		expiresAt:      expiresAt,
		status:         QRStatusPending,
		cancel:         cancel,
	}

	m.mu.Lock()
	m.pruneLocked(time.Now())
	m.sessions[sess.id] = sess
	snap := snapshotOf(sess)
	m.mu.Unlock()

	// 兜底自动清理：即使管理员扫码后未点击绑定，超时后也会自动清除内存中的全部设备 token。
	ttl := time.Until(expiresAt) + 2*time.Minute
	if ttl < time.Second {
		ttl = time.Second
	}
	// Keep only the id alive until the timer expires, never the device credentials.
	sessionID := sess.id
	time.AfterFunc(ttl, func() {
		m.DeleteSession(sessionID, ownerUserID)
	})

	go m.waitForLogin(waitCtx, sessionID, init.LoginPollURL, region)
	return snap, nil
}

func (m *QRSessionManager) waitForLogin(ctx context.Context, sessionID, pollURL, region string) {
	var (
		devices      []CloudDevice
		cloudSession *CloudSession
		err          error
	)
	if sc, ok := m.client.(CloudSessionClient); ok {
		var cs CloudSession
		devices, cs, err = sc.WaitQRAndFetchDevicesWithSession(ctx, pollURL, region)
		if err == nil && cs.ServiceToken != "" {
			cloudSession = &cs
		}
	} else {
		devices, err = m.client.WaitQRAndFetchDevices(ctx, pollURL, region)
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	sess, ok := m.sessions[sessionID]
	if !ok {
		return
	}
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || time.Now().After(sess.expiresAt) {
			sess.status = QRStatusExpired
			sess.message = "二维码已过期，请重新生成"
		} else if errors.Is(err, context.Canceled) {
			return
		} else {
			sess.status = QRStatusFailed
			sess.message = "米家扫码授权失败，请重试"
		}
		return
	}
	// Copy the provider list so later changes cannot change a model after inspection.
	sess.devices = append([]CloudDevice(nil), devices...)
	sess.cloudSession = cloudSession
	sess.status = QRStatusReady
	sess.message = "扫码成功，请核对设备类型和安装位置。"
}

// GetSession 查询扫码状态与脱敏设备列表；仅会话发起人可访问。
func (m *QRSessionManager) GetSession(sessionID, requesterUserID string) (QRSessionSnapshot, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	sess, ok := m.sessions[sessionID]
	if !ok {
		return QRSessionSnapshot{}, ErrQRSessionNotFound
	}
	if sess.ownerUserID != requesterUserID {
		return QRSessionSnapshot{}, ErrQRSessionForbidden
	}
	if (sess.status == QRStatusPending || sess.status == QRStatusReady) && time.Now().After(sess.expiresAt) {
		sess.devices, sess.cloudSession = nil, nil
		sess.status = QRStatusExpired
		sess.message = "二维码已过期，请重新生成"
		if sess.cancel != nil {
			sess.cancel()
		}
	}
	return snapshotOf(sess), nil
}

// PeekCloudSession 读取扫码会话中的米家云会话凭据（仅用于云控传输持久化，不返回前端）。
func (m *QRSessionManager) PeekCloudSession(sessionID, requesterUserID string) (CloudSession, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	sess, ok := m.sessions[sessionID]
	if !ok || sess.ownerUserID != requesterUserID || sess.status != QRStatusReady || sess.cloudSession == nil {
		return CloudSession{}, false
	}
	if time.Now().After(sess.expiresAt) {
		return CloudSession{}, false
	}
	return *sess.cloudSession, true
}

// PeekDevice 校验会话归属、未过期与就绪状态，返回选中的单台设备（不销毁会话，便于调用方先做校验与落盘）。
func (m *QRSessionManager) PeekDevice(sessionID, requesterUserID, deviceID string) (CloudDevice, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.peekDeviceLocked(sessionID, requesterUserID, deviceID)
}

func (m *QRSessionManager) peekDeviceLocked(sessionID, requesterUserID, deviceID string) (CloudDevice, error) {
	deviceID = strings.TrimSpace(deviceID)
	sess, ok := m.sessions[sessionID]
	if !ok {
		return CloudDevice{}, ErrQRSessionNotFound
	}
	if sess.ownerUserID != requesterUserID {
		return CloudDevice{}, ErrQRSessionForbidden
	}
	if time.Now().After(sess.expiresAt) {
		if sess.cancel != nil {
			sess.cancel()
		}
		delete(m.sessions, sessionID)
		return CloudDevice{}, ErrQRSessionNotFound
	}
	if sess.status != QRStatusReady {
		return CloudDevice{}, ErrQRSessionNotReady
	}
	var chosen *CloudDevice
	for i := range sess.devices {
		if deviceID != "" && sess.devices[i].DeviceID == deviceID {
			// An ambiguous provider ID cannot authorise either of the entries.
			if chosen != nil {
				return CloudDevice{}, ErrQRDeviceNotFound
			}
			chosen = &sess.devices[i]
		}
	}
	if chosen == nil {
		return CloudDevice{}, ErrQRDeviceNotFound
	}
	return *chosen, nil
}

// AcquireDevice reserves a one-use login across both binding endpoints without
// holding the manager lock during I/O. Defer finish(false) to permit a retry on
// failure, then call finish(true) once the binding is committed.
func (m *QRSessionManager) AcquireDevice(sessionID, requesterUserID, deviceID string) (CloudDevice, func(bool), error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	chosen, err := m.peekDeviceLocked(sessionID, requesterUserID, deviceID)
	if err != nil {
		return CloudDevice{}, nil, err
	}
	sess := m.sessions[sessionID]
	if sess.claimed {
		return CloudDevice{}, nil, ErrQRSessionBusy
	}
	sess.claimed = true
	var once sync.Once
	return chosen, func(committed bool) {
		once.Do(func() {
			m.mu.Lock()
			defer m.mu.Unlock()
			if m.sessions[sessionID] != sess {
				return
			}
			if committed || !time.Now().Before(sess.expiresAt) {
				if sess.cancel != nil {
					sess.cancel()
				}
				delete(m.sessions, sessionID)
				return
			}
			sess.claimed = false
		})
	}, nil
}

// DeleteSession 销毁内存中的扫码会话并释放全部设备 token。
func (m *QRSessionManager) DeleteSession(sessionID, requesterUserID string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	sess, ok := m.sessions[sessionID]
	if !ok || sess.ownerUserID != requesterUserID {
		return
	}
	if sess.cancel != nil {
		sess.cancel()
	}
	delete(m.sessions, sessionID)
}

// ConsumeDevice 取出用户选中的单台设备（含 token），并立即销毁该内存会话。
func (m *QRSessionManager) ConsumeDevice(sessionID, requesterUserID, deviceID string) (CloudDevice, error) {
	chosen, finish, err := m.AcquireDevice(sessionID, requesterUserID, deviceID)
	if err != nil {
		return CloudDevice{}, err
	}
	finish(true)
	return chosen, nil
}

func (m *QRSessionManager) pruneLocked(now time.Time) {
	for id, sess := range m.sessions {
		if now.After(sess.expiresAt.Add(2 * time.Minute)) {
			if sess.cancel != nil {
				sess.cancel()
			}
			delete(m.sessions, id)
		}
	}
}

func snapshotOf(sess *qrSession) QRSessionSnapshot {
	snap := QRSessionSnapshot{
		SessionID:      sess.id,
		Region:         sess.region,
		Status:         sess.status,
		QRImageDataURL: sess.qrImageDataURL,
		ExpiresAt:      sess.expiresAt,
		Message:        sess.message,
	}
	if sess.status == QRStatusReady {
		snap.Devices = make([]SafeCloudDevice, 0, len(sess.devices))
		counts := make(map[string]int, len(sess.devices))
		for _, d := range sess.devices {
			counts[d.DeviceID]++
		}
		for _, d := range sess.devices {
			p := d.Profile()
			if counts[d.DeviceID] > 1 {
				p.Bindable = false
				p.Reason = "扫码结果中有重复的设备编号，无法唯一确定这台设备。"
			}
			snap.Devices = append(snap.Devices, SafeCloudDevice{
				DeviceID: d.DeviceID,
				Name:     d.Name,
				Model:    d.Model,
				IP:       d.IP,
				Online:   d.Online,
				IsLight:  p.isLight(),
				Profile:  p,
			})
		}
		sort.SliceStable(snap.Devices, func(i, j int) bool {
			a, b := snap.Devices[i], snap.Devices[j]
			if a.Profile.Bindable != b.Profile.Bindable {
				return a.Profile.Bindable
			}
			if a.Profile.Bindable && (a.IP != "") != (b.IP != "") {
				return a.IP != ""
			}
			if a.Online != b.Online {
				return a.Online
			}
			return a.Name < b.Name
		})
	}
	return snap
}
