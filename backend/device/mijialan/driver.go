// Package mijialan 是米家 Wi-Fi/MIoT 台灯的编译期驱动插件。
//
// 它只实现设备层契约：由控制层按 item_type.driver=mijia-lan 路由命令，
// 插件本身不写数据库、不广播、不直接暴露 HTTP。传输层可替换：当前默认用
// 进程内测试设备；真实硬件由服务启动时注入 miIO 或云端 RPC 传输。
package mijialan

import (
	"context"
	"errors"
	"strings"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
)

// DriverName 是 item_type.driver 上的稳定驱动名。
const DriverName = "mijia-lan"

// Options 是驱动的可注入依赖；#80 用真实传输替换 NewTransport。
type Options struct {
	NewTransport func(binding device.Binding) Transport
	Tokens       TokenStore
}

// Driver 是米家台灯驱动工厂。
type Driver struct {
	simulated    bool
	newTransport func(binding device.Binding) Transport
}

// NewDriver 构造默认驱动：使用进程内本地测试设备，不依赖真实硬件。
func NewDriver() *Driver {
	return NewDriverWithOptions(Options{})
}

// NewDriverWithOptions 允许注入传输工厂与本地 token 存储。
func NewDriverWithOptions(options Options) *Driver {
	factory := options.NewTransport
	if factory == nil {
		factory = func(device.Binding) Transport {
			transport := NewTestTransport()
			transport.SetTokenStore(options.Tokens)
			return transport
		}
	}
	return &Driver{newTransport: factory, simulated: options.NewTransport == nil}
}

// NewDriverWithTransport 允许 #80 或测试只替换传输层。
func NewDriverWithTransport(factory func(binding device.Binding) Transport) *Driver {
	return NewDriverWithOptions(Options{NewTransport: factory})
}

func (d *Driver) Name() string { return DriverName }

func (d *Driver) supports(binding device.Binding) bool {
	model, _ := binding["model"].(string)
	return supportsLamp(model, d.simulated)
}

func (d *Driver) Probe(ctx context.Context, binding device.Binding) (device.ProbeResult, error) {
	if err := validateProbeBinding(binding); err != nil {
		return device.ProbeResult{}, err
	}
	if !d.supports(binding) {
		return device.ProbeResult{Code: "UNSUPPORTED_MODEL", Message: "当前台灯驱动不支持此型号，请核对设备型号。"}, nil
	}
	transport := d.newTransport(binding)
	if transport == nil {
		return device.ProbeResult{}, errors.New("mijia-lan 传输未初始化")
	}
	defer func() { _ = transport.Close() }()
	return transport.Probe(ctx, binding)
}

func (d *Driver) Open(_ context.Context, binding device.Binding) (device.Adapter, error) {
	// 未完成型号/deviceId/IP 接线的设备不进入控制路径；前端也不显示控制。
	if err := validateProbeBinding(binding); err != nil {
		return nil, err
	}
	if !d.supports(binding) {
		return nil, device.NewValidationError("当前台灯驱动不支持此型号，请核对设备型号。")
	}
	transport := d.newTransport(binding)
	if transport == nil {
		return nil, errors.New("mijia-lan 传输未初始化")
	}
	return NewAdapter(transport), nil
}

// PollState 实现 device.StatePoller：向米家台灯发送空命令触发只读 get_prop，
// 用于定时同步物理开关或米家 App 侧的状态变化。
func (d *Driver) PollState(ctx context.Context, binding device.Binding) (map[string]any, error) {
	if err := validateProbeBinding(binding); err != nil {
		return nil, err
	}
	if !d.supports(binding) {
		return nil, device.NewValidationError("当前台灯驱动不支持此型号，请核对设备型号。")
	}
	transport := d.newTransport(binding)
	if transport == nil {
		return nil, errors.New("mijia-lan 传输未初始化")
	}
	defer func() { _ = transport.Close() }()
	state, err := transport.Send(ctx, Command{})
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"on":         state.Power,
		"brightness": state.Brightness,
		"color_temp": state.ColorTemp,
	}, nil
}

func (d *Driver) Close() error { return nil }

// validateProbeBinding 在通用绑定校验之外要求接入向导的三个必填项。
func validateProbeBinding(binding device.Binding) error {
	if err := validateBinding(binding); err != nil {
		return err
	}
	for _, key := range []string{"model", "deviceId", "ip"} {
		value, ok := binding[key].(string)
		if !ok || strings.TrimSpace(value) == "" {
			return device.NewValidationError("接入绑定缺少 %s", key)
		}
	}
	return nil
}

// validateBinding 守住「绑定只放非敏感信息」：token 必须留在本地未入库配置。
// #78 的本地测试设备不要求 model/deviceId/ip；#79 的接入向导会补必填校验。
func validateBinding(binding device.Binding) error {
	for key, value := range binding {
		if strings.EqualFold(key, "token") {
			return device.NewValidationError("绑定里不能包含 token：凭据只放本地未入库配置")
		}
		switch key {
		case "model", "deviceId", "ip":
			if _, ok := value.(string); !ok {
				return device.NewValidationError("绑定字段 %q 必须是字符串", key)
			}
		}
	}
	return nil
}
