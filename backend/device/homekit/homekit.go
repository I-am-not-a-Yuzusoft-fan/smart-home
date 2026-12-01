// Package homekit 是 HomeKit IP 配件（HAP）的编译期驱动插件。
//
// 当前第一版支持单台 HomeKit 台灯：配对、开关/亮度/色温控制、命令后读回。
// 它不写数据库、不广播；状态/历史/命令日志仍由控制层单一写入点处理。
package homekit

import (
	"context"
	"errors"
	"fmt"
	"log"
	"strings"
	"time"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
)

// DriverName 是 item_type.driver 上的稳定驱动名。
const DriverName = "homekit-lan"

// 绑定字段：只放非敏感信息；设置码/配对密钥不在这里。
const (
	BindingAccessoryID = "accessoryId"
	BindingName        = "name"
	BindingIP          = "ip"
)

// Accessory 是发现结果的非敏感投影。
type Accessory struct {
	ID     string
	Name   string
	Model  string
	IP     string
	Port   int
	Paired bool
}

// Characteristic 是 Lightbulb 服务上的一个特征引用。
type Characteristic struct {
	Aid              uint64
	Iid              uint64
	Min              float64
	Max              float64
	HasMin           bool
	HasMax           bool
	RequiresResponse bool
}

// Lightbulb 是一台 HomeKit 灯的可控特征。
type Lightbulb struct {
	On           Characteristic
	Brightness   Characteristic
	ColorTemp    Characteristic
	HasColorTemp bool
}

// Session 是一次已配对的加密连接。
type Session interface {
	Lightbulb(ctx context.Context) (Lightbulb, error)
	Read(ctx context.Context, characteristic Characteristic) (any, error)
	Write(ctx context.Context, characteristic Characteristic, value any) error
	Close() error
}

// Client 是 HAP 传输的可替换边界；生产实现用 hkontroller，测试用 fake。
type Client interface {
	// Discover 在发现窗口内等待匹配的配件；match 为 nil 时返回当前已发现列表。
	Discover(ctx context.Context, timeout time.Duration, match func(Accessory) bool) ([]Accessory, error)
	Pair(ctx context.Context, accessoryID, setupCode string) (Accessory, error)
	Open(ctx context.Context, accessoryID string) (Session, error)
	Close() error
}

// Driver 是 HomeKit 台灯驱动。
type Driver struct {
	client  Client
	timeout time.Duration
}

// NewDriver 用 HAP 客户端构造驱动。
func NewDriver(client Client) *Driver {
	return &Driver{client: client, timeout: 4 * time.Second}
}

func (d *Driver) Name() string { return DriverName }

func (d *Driver) Probe(ctx context.Context, binding device.Binding) (device.ProbeResult, error) {
	accessory, err := d.find(ctx, binding)
	if err != nil {
		return device.ProbeResult{}, err
	}
	if accessory == nil {
		return device.ProbeResult{OK: false, Code: "DEVICE_UNAVAILABLE", Message: "未发现匹配的 HomeKit 配件"}, nil
	}
	if !accessory.Paired {
		return device.ProbeResult{OK: false, Code: "PAIRING_REQUIRED", Message: "配件尚未配对，请先完成配对"}, nil
	}
	session, err := d.client.Open(ctx, accessory.ID)
	if err != nil {
		return probeFailure(err, "配对验证失败或设备鉴权失败"), nil
	}
	defer func() { _ = session.Close() }()
	if _, err := session.Lightbulb(ctx); err != nil {
		switch {
		case errors.Is(err, errNoLightbulb):
			return device.ProbeResult{OK: false, Code: "UNSUPPORTED_ACCESSORY", Message: "配件没有可用的 Lightbulb 服务"}, nil
		case errors.Is(err, device.ErrTimeout):
			return device.ProbeResult{OK: false, Code: "DEVICE_TIMEOUT", Message: "设备没有响应，请稍后重试"}, nil
		case errors.Is(err, device.ErrUnavailable):
			return device.ProbeResult{OK: false, Code: "DEVICE_UNAVAILABLE", Message: "设备不可达"}, nil
		default:
			return device.ProbeResult{OK: false, Code: "UNSUPPORTED_ACCESSORY", Message: "配件能力读取失败"}, nil
		}
	}
	return device.ProbeResult{OK: true, Message: "HomeKit 配件可用"}, nil
}

func probeFailure(err error, fallbackMessage string) device.ProbeResult {
	switch {
	case errors.Is(err, device.ErrTimeout):
		return device.ProbeResult{OK: false, Code: "DEVICE_TIMEOUT", Message: "设备没有响应，请稍后重试"}
	case errors.Is(err, device.ErrUnavailable):
		return device.ProbeResult{OK: false, Code: "DEVICE_UNAVAILABLE", Message: "设备不可达"}
	default:
		return device.ProbeResult{OK: false, Code: "AUTH_FAILED", Message: fallbackMessage}
	}
}

// Pair 是可选配对能力；setupCode 只在此调用中使用，不落库/不回显。
func (d *Driver) Pair(ctx context.Context, binding device.Binding, setupCode string) (device.ProbeResult, error) {
	if err := validateBinding(binding); err != nil {
		return device.ProbeResult{}, err
	}
	code := normalizeSetupCode(setupCode)
	if len(code) != 8 {
		return device.ProbeResult{OK: false, Code: "VALIDATION_FAILED", Message: "HomeKit 设置码必须是 8 位数字"}, nil
	}
	accessory, err := d.find(ctx, binding)
	if err != nil {
		return device.ProbeResult{}, err
	}
	if accessory == nil {
		return device.ProbeResult{OK: false, Code: "DEVICE_UNAVAILABLE", Message: "未发现匹配的 HomeKit 配件"}, nil
	}
	if _, err := d.client.Pair(ctx, accessory.ID, code); err != nil {
		switch {
		case errors.Is(err, device.ErrTimeout):
			return device.ProbeResult{OK: false, Code: "DEVICE_TIMEOUT", Message: "配对超时，请检查设备与网络"}, nil
		case errors.Is(err, device.ErrUnavailable):
			return device.ProbeResult{OK: false, Code: "DEVICE_UNAVAILABLE", Message: "设备不可达，无法配对"}, nil
		default:
			return device.ProbeResult{OK: false, Code: "AUTH_FAILED", Message: "配对失败：设置码错误或设备拒绝"}, nil
		}
	}
	return device.ProbeResult{OK: true, Message: "配对成功"}, nil
}

func (d *Driver) Open(ctx context.Context, binding device.Binding) (device.Adapter, error) {
	if err := validateBinding(binding); err != nil {
		return nil, err
	}
	accessory, err := d.find(ctx, binding)
	if err != nil {
		return nil, err
	}
	if accessory == nil {
		return nil, fmt.Errorf("%w: 未发现匹配的 HomeKit 配件", device.ErrUnavailable)
	}
	if !accessory.Paired {
		return nil, device.NewValidationError("HomeKit 配件尚未配对：请先在接入向导完成配对")
	}
	session, err := d.client.Open(ctx, accessory.ID)
	if err != nil {
		log.Printf("homekit: 打开配件 %s 失败: %v", accessory.ID, err)
		return nil, err
	}
	bulb, err := session.Lightbulb(ctx)
	if err != nil {
		_ = session.Close()
		return nil, device.NewValidationError("HomeKit 配件没有可用的 Lightbulb 服务")
	}
	return &Adapter{session: session, bulb: bulb}, nil
}

func (d *Driver) Close() error {
	if d.client == nil {
		return nil
	}
	return d.client.Close()
}

func (d *Driver) find(ctx context.Context, binding device.Binding) (*Accessory, error) {
	if err := validateBinding(binding); err != nil {
		return nil, err
	}
	timeout := d.timeout
	if timeout <= 0 {
		timeout = 4 * time.Second
	}
	id, _ := binding[BindingAccessoryID].(string)
	name, _ := binding[BindingName].(string)
	ip, _ := binding[BindingIP].(string)
	// 强标识优先：accessoryId > IP > name。HomeKit 允许配件重名，
	// 同时给出 name 和 IP 时不能让 name 命中的另一台灯覆盖 IP。
	var matches func(Accessory) bool
	switch {
	case strings.TrimSpace(id) != "":
		matches = func(accessory Accessory) bool {
			return strings.EqualFold(strings.TrimSpace(id), accessory.ID)
		}
	case strings.TrimSpace(ip) != "":
		matches = func(accessory Accessory) bool {
			return strings.TrimSpace(ip) == accessory.IP
		}
	case strings.TrimSpace(name) != "":
		matches = func(accessory Accessory) bool {
			return strings.EqualFold(strings.TrimSpace(name), accessory.Name)
		}
	default:
		return nil, device.NewValidationError("HomeKit 绑定至少需要 accessoryId、name 或 ip 之一")
	}
	// 有些配件不主动发 mDNS 组播，只在 loopback 上代理它的单播信息，
	// 让 HAP 客户端能在本机发现并连接到真实 IP。
	if strings.TrimSpace(ip) != "" {
		if proxier, ok := d.client.(interface{ EnsureProxy(string, int) error }); ok {
			if err := proxier.EnsureProxy(ip, 80); err != nil {
				log.Printf("homekit: 为 %s 建立 mDNS 代理失败: %v", ip, err)
			}
		}
	}
	accessories, err := d.client.Discover(ctx, timeout, matches)
	if err != nil {
		return nil, err
	}
	for i := range accessories {
		if matches(accessories[i]) {
			return &accessories[i], nil
		}
	}
	return nil, nil
}

func validateBinding(binding device.Binding) error {
	for key := range binding {
		switch strings.ToLower(strings.TrimSpace(key)) {
		case "setupcode", "setup_code", "pairingcode", "pairing_code", "token", "password", "secret":
			return device.NewValidationError("绑定里不能包含设置码/token：凭据只放本地未入库配置")
		}
	}
	_, hasID := binding[BindingAccessoryID]
	_, hasName := binding[BindingName]
	_, hasIP := binding[BindingIP]
	if !hasID && !hasName && !hasIP {
		return device.NewValidationError("HomeKit 绑定至少需要 accessoryId、name 或 ip 之一")
	}
	return nil
}

func normalizeSetupCode(code string) string {
	var digits strings.Builder
	for _, r := range code {
		if r >= '0' && r <= '9' {
			digits.WriteRune(r)
		}
	}
	out := digits.String()
	if len(out) == 8 {
		return out
	}
	return ""
}

var (
	errNoLightbulb = errors.New("no lightbulb service")
	errAuthFailed  = errors.New("homekit authentication failed")
)
