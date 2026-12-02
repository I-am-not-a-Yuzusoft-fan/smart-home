package mijialan

import (
	"context"
	"encoding/json"
	"math"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
)

// Adapter 把类型模板上的能力项映射成米家台灯协议命令，并把设备回报值交回控制层。
//
// 它不写库、不广播：状态、历史、命令日志仍由控制层单一写入点处理。
type Adapter struct {
	transport Transport
}

// NewAdapter 用可替换的传输实现构造适配器。
func NewAdapter(transport Transport) *Adapter {
	return &Adapter{transport: transport}
}

func (a *Adapter) Dispatch(ctx context.Context, command device.Command) (any, error) {
	request, err := requestFor(command.CapabilityKey, command.Value)
	if err != nil {
		return nil, err
	}
	state, err := a.transport.Send(ctx, request)
	if err != nil {
		return nil, err
	}
	value, err := state.valueFor(command.CapabilityKey)
	if err != nil {
		return nil, err
	}
	// 返回设备实测值，控制层据此把 source 写成 device。
	return device.ReportedValue{Value: value}, nil
}

func (a *Adapter) Close() error {
	return a.transport.Close()
}

// requestFor 把能力项映射为协议字段，并做协议单位换算。
// brightness 在协议里是 1–100 的档位（能力值允许 0，按最低档处理）。
func requestFor(key string, value any) (Command, error) {
	switch key {
	case "on":
		power, ok := value.(bool)
		if !ok {
			return Command{}, device.NewValidationError("能力项 %q 需要布尔值", key)
		}
		return Command{Power: &power}, nil
	case "brightness":
		number, ok := asNumber(value)
		if !ok {
			return Command{}, device.NewValidationError("能力项 %q 需要数值", key)
		}
		level := clamp(int(math.Round(number)), 1, 100)
		return Command{Brightness: &level}, nil
	case "color_temp":
		number, ok := asNumber(value)
		if !ok {
			return Command{}, device.NewValidationError("能力项 %q 需要数值", key)
		}
		kelvin := clamp(int(math.Round(number)), 2700, 6500)
		return Command{ColorTemp: &kelvin}, nil
	default:
		return Command{}, device.NewValidationError("mijia-lan 不支持能力项 %q", key)
	}
}

func (s State) valueFor(key string) (any, error) {
	switch key {
	case "on":
		return s.Power, nil
	case "brightness":
		return s.Brightness, nil
	case "color_temp":
		return s.ColorTemp, nil
	default:
		return nil, device.NewValidationError("mijia-lan 不支持能力项 %q", key)
	}
}

func asNumber(value any) (float64, bool) {
	switch number := value.(type) {
	case float64:
		return number, true
	case float32:
		return float64(number), true
	case int:
		return float64(number), true
	case int64:
		return float64(number), true
	case json.Number:
		parsed, err := number.Float64()
		return parsed, err == nil
	default:
		return 0, false
	}
}
