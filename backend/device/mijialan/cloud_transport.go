package mijialan

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
)

// CloudSessionStore 读写按设备维度缓存的米家云控制会话（仅驻留后端，不入库、不进日志）。
type CloudSessionStore interface {
	Session(deviceID string) (CloudSession, bool)
	SetSession(deviceID string, sess CloudSession) error
}

// FileCloudSessionStore 将米家云会话保存在内存并可选同步到本地 0600 文件。
type FileCloudSessionStore struct {
	Path     string
	mu       sync.Mutex
	sessions map[string]CloudSession
}

// NewFileCloudSessionStore 创建带内存缓存与本地文件持久化的米家云会话存储。
func NewFileCloudSessionStore(path string) *FileCloudSessionStore {
	return &FileCloudSessionStore{
		Path:     strings.TrimSpace(path),
		sessions: make(map[string]CloudSession),
	}
}

func (s *FileCloudSessionStore) Session(deviceID string) (CloudSession, bool) {
	if s == nil {
		return CloudSession{}, false
	}
	deviceID = strings.TrimSpace(deviceID)
	if deviceID == "" {
		return CloudSession{}, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if sess, ok := s.sessions[deviceID]; ok && sess.ServiceToken != "" {
		return sess, true
	}
	if s.Path == "" {
		return CloudSession{}, false
	}
	raw, err := os.ReadFile(s.Path)
	if err != nil {
		return CloudSession{}, false
	}
	var loaded map[string]CloudSession
	if err := json.Unmarshal(raw, &loaded); err != nil {
		return CloudSession{}, false
	}
	for k, v := range loaded {
		s.sessions[k] = v
	}
	sess, ok := s.sessions[deviceID]
	return sess, ok && sess.ServiceToken != ""
}

func (s *FileCloudSessionStore) SetSession(deviceID string, sess CloudSession) error {
	if s == nil {
		return errors.New("云会话存储未初始化")
	}
	deviceID = strings.TrimSpace(deviceID)
	if deviceID == "" || strings.TrimSpace(sess.ServiceToken) == "" || strings.TrimSpace(sess.SSecurity) == "" || strings.TrimSpace(sess.UserID) == "" {
		return errors.New("米家云会话信息不完整")
	}
	if strings.TrimSpace(sess.Region) == "" {
		sess.Region = "cn"
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.sessions == nil {
		s.sessions = make(map[string]CloudSession)
	}
	if s.Path != "" {
		if raw, err := os.ReadFile(s.Path); err == nil && len(strings.TrimSpace(string(raw))) > 0 {
			var existing map[string]CloudSession
			if json.Unmarshal(raw, &existing) == nil {
				for k, v := range existing {
					if _, present := s.sessions[k]; !present {
						s.sessions[k] = v
					}
				}
			}
		}
	}
	s.sessions[deviceID] = sess
	if s.Path == "" {
		return nil
	}
	dir := filepath.Dir(s.Path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	_ = restrictCredentialPath(dir, 0o700)
	encoded, err := json.MarshalIndent(s.sessions, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	tmp, err := os.CreateTemp(dir, ".mijia-cloud-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
	}
	if err := restrictCredentialPath(tmpName, 0o600); err != nil {
		cleanup()
		return err
	}
	if _, err := tmp.Write(encoded); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Sync(); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, s.Path); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return restrictCredentialPath(s.Path, 0o600)
}

const defaultHouseholdUUIDStr = "00000000-0000-4000-8000-000000000001"

// ScopedCredentialKey 构造按家庭组隔离的米家凭据存储键（householdId:deviceId）。
func ScopedCredentialKey(householdID, deviceID string) string {
	hh := strings.TrimSpace(householdID)
	dev := strings.TrimSpace(deviceID)
	if hh == "" || dev == "" {
		return dev
	}
	return hh + ":" + dev
}

// CloudRPCClient 抽象米家云端 RPC 调用，便于单元测试注入假实现。
type CloudRPCClient interface {
	CallDeviceRPC(ctx context.Context, sess CloudSession, deviceID, method string, params any) (json.RawMessage, error)
}

// CloudTransport 通过小米云端 RC4 RPC（/app/home/rpc/<did>）远程控制真实米家灯具，
// 使云端部署在无法直连家庭局域网 UDP 54321 时也能操控家中真实设备。
type CloudTransport struct {
	deviceID    string
	householdID string
	client      CloudRPCClient
	sessions    CloudSessionStore

	mu     sync.Mutex
	closed bool
}

// NewCloudTransport 构造米家云控传输实现。
func NewCloudTransport(binding device.Binding, client CloudRPCClient, sessions CloudSessionStore) *CloudTransport {
	devID, _ := binding["deviceId"].(string)
	hhID, _ := binding["householdId"].(string)
	return &CloudTransport{
		deviceID:    strings.TrimSpace(devID),
		householdID: strings.TrimSpace(hhID),
		client:      client,
		sessions:    sessions,
	}
}

func (t *CloudTransport) lookupSession(hhID, devID string) (CloudSession, bool) {
	if t.sessions == nil || strings.TrimSpace(devID) == "" {
		return CloudSession{}, false
	}
	hhID = strings.TrimSpace(hhID)
	if hhID != "" {
		if sess, ok := t.sessions.Session(ScopedCredentialKey(hhID, devID)); ok {
			return sess, true
		}
		// 仅默认演示家庭兼容迁移前未带 householdId 前缀的旧凭据；新建家庭严格隔离。
		if hhID != defaultHouseholdUUIDStr {
			return CloudSession{}, false
		}
	}
	return t.sessions.Session(devID)
}

func (t *CloudTransport) Probe(ctx context.Context, binding device.Binding) (device.ProbeResult, error) {
	devID, _ := binding["deviceId"].(string)
	devID = strings.TrimSpace(devID)
	if devID == "" {
		devID = t.deviceID
	}
	hhID, _ := binding["householdId"].(string)
	hhID = strings.TrimSpace(hhID)
	if hhID == "" {
		hhID = t.householdID
	}
	if devID == "" {
		return device.ProbeResult{OK: false, Code: "VALIDATION_FAILED", Message: "缺少设备 deviceId"}, nil
	}
	if t.client == nil || t.sessions == nil {
		return device.ProbeResult{OK: false, Code: "INTERNAL", Message: "米家云控传输未初始化"}, nil
	}
	sess, ok := t.lookupSession(hhID, devID)
	if !ok {
		return device.ProbeResult{OK: false, Code: "AUTH_FAILED", Message: "缺少有效米家云会话，请通过米家扫码重新绑定设备"}, nil
	}
	if _, err := t.readState(ctx, sess, devID); err != nil {
		return probeResultFromMiIOError(err), nil
	}
	return device.ProbeResult{OK: true, Message: "米家云端设备可用"}, nil
}

func (t *CloudTransport) Send(ctx context.Context, command Command) (State, error) {
	if err := ctx.Err(); err != nil {
		return State{}, device.ErrTimeout
	}
	t.mu.Lock()
	closed := t.closed
	t.mu.Unlock()
	if closed {
		return State{}, device.ErrUnavailable
	}
	if t.client == nil || t.sessions == nil {
		return State{}, device.ErrUnavailable
	}
	sess, ok := t.lookupSession(t.householdID, t.deviceID)
	if !ok {
		return State{}, device.NewValidationError("缺少有效米家云会话，请重新扫码绑定")
	}

	if command.Power != nil {
		val := "off"
		if *command.Power {
			val = "on"
		}
		if _, err := t.client.CallDeviceRPC(ctx, sess, t.deviceID, "set_power", []any{val, "smooth", 500}); err != nil {
			log.Printf("mijia-cloud: set_power device=%s 失败: %v", t.deviceID, err)
			return State{}, normalizeMiIOError(err)
		}
	}
	if command.Brightness != nil {
		level := clamp(*command.Brightness, 1, 100)
		if _, err := t.client.CallDeviceRPC(ctx, sess, t.deviceID, "set_bright", []any{level, "smooth", 500}); err != nil {
			log.Printf("mijia-cloud: set_bright device=%s 失败: %v", t.deviceID, err)
			return State{}, normalizeMiIOError(err)
		}
	}
	if command.ColorTemp != nil {
		kelvin := clamp(*command.ColorTemp, 2700, 6500)
		if _, err := t.client.CallDeviceRPC(ctx, sess, t.deviceID, "set_ct_abx", []any{kelvin, "smooth", 500}); err != nil {
			log.Printf("mijia-cloud: set_ct_abx device=%s 失败: %v", t.deviceID, err)
			return State{}, normalizeMiIOError(err)
		}
	}

	state, err := t.readState(ctx, sess, t.deviceID)
	if err != nil {
		log.Printf("mijia-cloud: get_prop device=%s 失败: %v", t.deviceID, err)
		return State{}, normalizeMiIOError(err)
	}
	return state, nil
}

func (t *CloudTransport) Close() error {
	t.mu.Lock()
	t.closed = true
	t.mu.Unlock()
	return nil
}

func (t *CloudTransport) readState(ctx context.Context, sess CloudSession, deviceID string) (State, error) {
	res, err := t.client.CallDeviceRPC(ctx, sess, deviceID, "get_prop", []any{"power", "bright", "ct"})
	if err != nil {
		return State{}, err
	}
	var vals []any
	if err := json.Unmarshal(res, &vals); err != nil || len(vals) < 3 {
		return State{}, fmt.Errorf("%w: invalid get_prop result", errMiIOUnavailable)
	}
	powerStr := strings.ToLower(strings.TrimSpace(fmt.Sprint(vals[0])))
	bright, err1 := parseIntLoose(vals[1])
	ct, err2 := parseIntLoose(vals[2])
	if err1 != nil || err2 != nil {
		return State{}, fmt.Errorf("%w: invalid numeric prop", errMiIOUnavailable)
	}
	return State{
		Power:      powerStr == "on" || powerStr == "true" || powerStr == "1",
		Brightness: clamp(bright, 1, 100),
		ColorTemp:  clamp(ct, 2700, 6500),
	}, nil
}
