// Package mijialan 是米家 Wi-Fi/MIoT 台灯的编译期驱动插件。
//
// 它只实现设备层契约：由控制层按 item_type.driver=mijia-lan 路由命令，
// 插件本身不写数据库、不广播、不直接暴露 HTTP。传输层可替换：#78 默认用
// 进程内测试设备，#80 再替换为真实局域网协议。
package mijialan

import (
	"context"
	"errors"
	"strings"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
)

// DriverName 是 item_type.driver 上的稳定驱动名。
const DriverName = "mijia-lan"

// Driver 是米家台灯驱动工厂。
type Driver struct {
	newTransport func(binding device.Binding) Transport
}

// NewDriver 构造默认驱动：使用进程内本地测试设备，不依赖真实硬件。
func NewDriver() *Driver {
	return NewDriverWithTransport(func(device.Binding) Transport {
		return NewTestTransport()
	})
}

// NewDriverWithTransport 允许 #80 或测试替换传输层。
func NewDriverWithTransport(factory func(binding device.Binding) Transport) *Driver {
	if factory == nil {
		factory = func(device.Binding) Transport { return NewTestTransport() }
	}
	return &Driver{newTransport: factory}
}

func (d *Driver) Name() string { return DriverName }

func (d *Driver) Probe(ctx context.Context, binding device.Binding) (device.ProbeResult, error) {
	if err := validateBinding(binding); err != nil {
		return device.ProbeResult{}, err
	}
	transport := d.newTransport(binding)
	if transport == nil {
		return device.ProbeResult{}, errors.New("mijia-lan 传输未初始化")
	}
	defer func() { _ = transport.Close() }()
	return transport.Probe(ctx, binding)
}

func (d *Driver) Open(_ context.Context, binding device.Binding) (device.Adapter, error) {
	if err := validateBinding(binding); err != nil {
		return nil, err
	}
	transport := d.newTransport(binding)
	if transport == nil {
		return nil, errors.New("mijia-lan 传输未初始化")
	}
	return NewAdapter(transport), nil
}

func (d *Driver) Close() error { return nil }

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
