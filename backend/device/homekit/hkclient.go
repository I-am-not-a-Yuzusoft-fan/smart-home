package homekit

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/shabunin/dnssd"
	"github.com/shabunin/hkontroller"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
)

// hkClient 是 Client 的生产实现：hkontroller 负责 HAP 配对、加密会话与特征读写。
type hkClient struct {
	controller *hkontroller.Controller
	mu         sync.Mutex // 保护 started
	started    bool
	changed    chan struct{} // 有新配件被发现时发信号（容量 1，允许合并）

	proxyMu     sync.Mutex
	responder   dnssd.Responder
	proxyCtx    context.Context
	proxyCancel context.CancelFunc
	proxies     map[string]bool
}

// NewHkClient 用本地未入库的 pairing store 构造 HAP 客户端。
func NewHkClient(storeDir string) (Client, error) {
	if strings.TrimSpace(storeDir) == "" {
		return nil, errors.New("HomeKit pairing store 不能为空")
	}
	if err := os.MkdirAll(storeDir, 0o700); err != nil {
		return nil, fmt.Errorf("创建 HomeKit pairing store 失败: %w", err)
	}
	controller, err := hkontroller.NewController(hkontroller.NewFsStore(storeDir), "smart-home")
	if err != nil {
		return nil, fmt.Errorf("初始化 HomeKit controller 失败: %w", err)
	}
	if err := controller.LoadPairings(); err != nil {
		return nil, fmt.Errorf("加载 HomeKit pairing 失败: %w", err)
	}
	client := &hkClient{controller: controller, changed: make(chan struct{}, 1)}
	// 后台常驻发现：第一次命令/探测时通常已有缓存，不必每个请求重新等 mDNS 窗口。
	client.startDiscovery()
	return client, nil
}

func (c *hkClient) startDiscovery() {
	c.mu.Lock()
	if c.started {
		c.mu.Unlock()
		return
	}
	c.started = true
	c.mu.Unlock()

	discovered, lost := c.controller.StartDiscoveryWithContext(context.Background())
	go func() {
		for {
			select {
			case _, ok := <-discovered:
				if !ok {
					return
				}
				select {
				case c.changed <- struct{}{}:
				default:
				}
			case _, ok := <-lost:
				if !ok {
					return
				}
			}
		}
	}()
}

func (c *hkClient) Discover(ctx context.Context, timeout time.Duration, match func(Accessory) bool) ([]Accessory, error) {
	c.startDiscovery()
	if timeout <= 0 {
		timeout = 4 * time.Second
	}
	deadline := time.Now().Add(timeout)
	for {
		accessories := c.discovered()
		if match == nil || anyMatch(accessories, match) {
			return accessories, nil
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return accessories, nil
		}
		timer := time.NewTimer(remaining)
		select {
		case <-ctx.Done():
			timer.Stop()
			// 发现窗口被上层命令预算截断：返回已发现列表，让调用方判定“未找到”，
			// 而不是把配置/发现问题误报成设备超时。
			return c.discovered(), nil
		case <-c.changed:
			timer.Stop()
		case <-timer.C:
		}
	}
}

func (c *hkClient) discovered() []Accessory {
	devices := c.controller.GetAllDevices()
	out := make([]Accessory, 0, len(devices))
	for _, d := range devices {
		if !d.IsDiscovered() {
			continue
		}
		out = append(out, accessoryOf(d))
	}
	return out
}

func anyMatch(accessories []Accessory, match func(Accessory) bool) bool {
	for _, accessory := range accessories {
		if match(accessory) {
			return true
		}
	}
	return false
}

func (c *hkClient) Pair(ctx context.Context, accessoryID, setupCode string) (Accessory, error) {
	d := c.findDevice(accessoryID)
	if d == nil {
		return Accessory{}, device.ErrUnavailable
	}
	select {
	case <-ctx.Done():
		return Accessory{}, device.ErrTimeout
	default:
	}
	if !d.IsPaired() {
		if err := d.PairSetup(formatSetupCode(setupCode)); err != nil {
			return Accessory{}, classifyPairError(err)
		}
	}
	if err := d.PairVerify(); err != nil {
		return Accessory{}, classifyPairError(err)
	}
	if err := d.GetAccessories(); err != nil {
		return Accessory{}, normalizeError(err)
	}
	return accessoryOf(d), nil
}

func (c *hkClient) Open(ctx context.Context, accessoryID string) (Session, error) {
	select {
	case <-ctx.Done():
		return nil, device.ErrTimeout
	default:
	}
	d := c.findDevice(accessoryID)
	if d == nil {
		return nil, device.ErrUnavailable
	}
	if !d.IsPaired() {
		return nil, device.NewValidationError("HomeKit 配件尚未配对")
	}
	if !d.IsVerified() {
		if err := d.PairVerify(); err != nil {
			log.Printf("homekit: Open PairVerify %s 失败: %v", accessoryID, err)
			return nil, classifyPairError(err)
		}
	}
	if err := d.GetAccessories(); err != nil {
		log.Printf("homekit: Open GetAccessories %s 失败: %v", accessoryID, err)
		return nil, normalizeError(err)
	}
	return &hkSession{device: d}, nil
}

func (c *hkClient) Close() error {
	c.proxyMu.Lock()
	if c.proxyCancel != nil {
		c.proxyCancel()
	}
	c.responder = nil
	c.proxies = nil
	c.proxyMu.Unlock()

	c.controller.StopDiscovery()
	for _, d := range c.controller.GetAllDevices() {
		_ = d.Close()
	}
	return nil
}

func (c *hkClient) findDevice(accessoryID string) *hkontroller.Device {
	for _, d := range c.controller.GetAllDevices() {
		if strings.EqualFold(d.Id(), accessoryID) || strings.EqualFold(d.CurrentName(), accessoryID) {
			return d
		}
	}
	return nil
}

func accessoryOf(d *hkontroller.Device) Accessory {
	advertisement := d.Advertisement()
	ip := ""
	for _, candidate := range advertisement.IPs {
		if candidate.IsLoopback() {
			continue
		}
		ip = candidate.String()
		break
	}
	return Accessory{
		ID:     d.Id(),
		Name:   d.CurrentName(),
		Model:  advertisement.Text["md"],
		IP:     ip,
		Port:   advertisement.Port,
		Paired: d.IsPaired(),
	}
}

type hkSession struct {
	device *hkontroller.Device
}

func (s *hkSession) Lightbulb(_ context.Context) (Lightbulb, error) {
	for _, accessory := range s.device.Accessories() {
		service := accessory.GetService(hkontroller.SType_LightBulb)
		if service == nil {
			continue
		}
		on := service.GetCharacteristic(hkontroller.CType_On)
		brightness := service.GetCharacteristic(hkontroller.CType_Brightness)
		if on == nil || brightness == nil {
			continue
		}
		colorTemp := service.GetCharacteristic(hkontroller.CType_ColorTemperature)
		// CharacteristicDescription 在 service 里通常只带 iid；aid 属于 accessory。
		bulb := Lightbulb{
			On:           characteristicOf(on, accessory.Id),
			Brightness:   characteristicOf(brightness, accessory.Id),
			HasColorTemp: colorTemp != nil,
		}
		if colorTemp != nil {
			bulb.ColorTemp = characteristicOf(colorTemp, accessory.Id)
		}
		return bulb, nil
	}
	return Lightbulb{}, errNoLightbulb
}

func (s *hkSession) Read(ctx context.Context, characteristic Characteristic) (any, error) {
	if err := s.ensureVerified(ctx); err != nil {
		return nil, err
	}
	value, err := s.device.GetCharacteristic(characteristic.Aid, characteristic.Iid)
	if err != nil {
		return nil, normalizeError(err)
	}
	if value.Status != nil && *value.Status != 0 {
		return nil, fmt.Errorf("%w: HAP status %d", device.ErrUnavailable, *value.Status)
	}
	return value.Value, nil
}

func (s *hkSession) Write(ctx context.Context, characteristic Characteristic, value any) error {
	if err := s.ensureVerified(ctx); err != nil {
		return err
	}
	if characteristic.RequiresResponse {
		if _, err := s.device.PutCharacteristicWithResponse(characteristic.Aid, characteristic.Iid, value); err != nil {
			return normalizeError(err)
		}
		return nil
	}
	if err := s.device.PutCharacteristic(characteristic.Aid, characteristic.Iid, value); err != nil {
		return normalizeError(err)
	}
	return nil
}

func (s *hkSession) ensureVerified(ctx context.Context) error {
	select {
	case <-ctx.Done():
		return device.ErrTimeout
	default:
	}
	if s.device.IsVerified() {
		return nil
	}
	if err := s.device.PairVerify(); err != nil {
		return normalizeError(err)
	}
	return nil
}

// Close 只释放本次会话引用，不关闭 controller 缓存的 Device 连接：
// 探测与命令共享同一配件连接，探测结束不能把在途命令的连接关掉。
// 进程退出时 hkClient.Close 统一关闭 Device。
func (s *hkSession) Close() error { return nil }

func characteristicOf(c *hkontroller.CharacteristicDescription, aid uint64) Characteristic {
	out := Characteristic{Aid: aid, Iid: c.Iid}
	if min, ok := asFloat(c.MinValue); ok {
		out.Min = min
		out.HasMin = true
	}
	if max, ok := asFloat(c.MaxValue); ok {
		out.Max = max
		out.HasMax = true
	}
	for _, permission := range c.Permissions {
		if permission == "wr" {
			out.RequiresResponse = true
			break
		}
	}
	return out
}

func classifyPairError(err error) error {
	var setupErr *hkontroller.PairSetupError
	var verifyErr *hkontroller.PairVerifyError
	if errors.As(err, &setupErr) || errors.As(err, &verifyErr) {
		return fmt.Errorf("%w: %v", errAuthFailed, err)
	}
	return normalizeError(err)
}

func normalizeError(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return device.ErrTimeout
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return device.ErrTimeout
	}
	return fmt.Errorf("%w: %v", device.ErrUnavailable, err)
}

// formatSetupCode 把 8 位数字格式化为 HAP 常见的 xxx-xx-xxx。
func formatSetupCode(code string) string {
	digits := normalizeSetupCode(code)
	if len(digits) != 8 {
		return code
	}
	return digits[:3] + "-" + digits[3:5] + "-" + digits[5:]
}
