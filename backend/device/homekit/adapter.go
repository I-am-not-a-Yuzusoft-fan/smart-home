package homekit

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"math"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
)

// Adapter 把类型模板能力映射到 HomeKit Lightbulb 特征，并在写入后读回。
//
// 它不写库、不广播：状态/历史/命令日志仍由控制层单一写入点处理。
type Adapter struct {
	session Session
	bulb    Lightbulb
}

func (a *Adapter) Dispatch(ctx context.Context, command device.Command) (any, error) {
	characteristic, value, normalize, err := a.mapWrite(command.CapabilityKey, command.Value)
	if err != nil {
		return nil, err
	}
	if err := a.session.Write(ctx, characteristic, value); err != nil {
		log.Printf("homekit: 写 %s (aid=%d iid=%d value=%v) 失败: %v", command.CapabilityKey, characteristic.Aid, characteristic.Iid, value, err)
		return nil, err
	}
	raw, err := a.session.Read(ctx, characteristic)
	if err != nil {
		log.Printf("homekit: 读 %s (aid=%d iid=%d) 失败: %v", command.CapabilityKey, characteristic.Aid, characteristic.Iid, err)
		return nil, err
	}
	reported, err := normalize(raw)
	if err != nil {
		return nil, err
	}
	return device.ReportedValue{Value: reported}, nil
}

func (a *Adapter) Close() error {
	if a.session == nil {
		return nil
	}
	return a.session.Close()
}

func (a *Adapter) mapWrite(key string, value any) (Characteristic, any, func(any) (any, error), error) {
	switch key {
	case "on":
		power, ok := value.(bool)
		if !ok {
			return Characteristic{}, nil, nil, device.NewValidationError("能力项 %q 需要布尔值", key)
		}
		return a.bulb.On, power, asBoolValue, nil
	case "brightness":
		number, ok := asFloat(value)
		if !ok {
			return Characteristic{}, nil, nil, device.NewValidationError("能力项 %q 需要数值", key)
		}
		brightness := clampInt(int(math.Round(number)), 0, 100)
		if a.bulb.Brightness.HasMin {
			brightness = maxInt(brightness, int(math.Round(a.bulb.Brightness.Min)))
		}
		if a.bulb.Brightness.HasMax {
			brightness = minInt(brightness, int(math.Round(a.bulb.Brightness.Max)))
		}
		return a.bulb.Brightness, brightness, asBrightnessValue, nil
	case "color_temp":
		if !a.bulb.HasColorTemp {
			return Characteristic{}, nil, nil, device.NewValidationError("该 HomeKit 台灯不支持色温")
		}
		number, ok := asFloat(value)
		if !ok || number <= 0 {
			return Characteristic{}, nil, nil, device.NewValidationError("能力项 %q 需要正数色温", key)
		}
		raw := colorTempToDevice(number, a.bulb.ColorTemp)
		return a.bulb.ColorTemp, raw, func(v any) (any, error) {
			return colorTempFromDevice(v, a.bulb.ColorTemp)
		}, nil
	default:
		return Characteristic{}, nil, nil, device.NewValidationError("homekit-lan 不支持能力项 %q", key)
	}
}

func asBoolValue(raw any) (any, error) {
	value, ok := raw.(bool)
	if !ok {
		return nil, fmt.Errorf("设备返回的开关值不是布尔值: %T", raw)
	}
	return value, nil
}

func asBrightnessValue(raw any) (any, error) {
	number, ok := asFloat(raw)
	if !ok {
		return nil, fmt.Errorf("设备返回的亮度不是数值: %T", raw)
	}
	return int(math.Round(number)), nil
}

// colorTempToDevice 处理 HomeKit 的色温单位：standard HAP 用 mireds（1e6/K）。
// 如果配件声明的范围明显是 Kelvin（>1000），则按 Kelvin 直接写。
func colorTempToDevice(kelvin float64, characteristic Characteristic) int {
	if characteristic.HasMax && characteristic.Max > 1000 {
		return clampCharacteristic(int(math.Round(kelvin)), characteristic)
	}
	return clampCharacteristic(int(math.Round(1_000_000/kelvin)), characteristic)
}

func colorTempFromDevice(raw any, characteristic Characteristic) (any, error) {
	number, ok := asFloat(raw)
	if !ok || number <= 0 {
		return nil, fmt.Errorf("设备返回的色温不是正数: %T", raw)
	}
	if characteristic.HasMax && characteristic.Max > 1000 {
		return int(math.Round(number)), nil
	}
	return int(math.Round(1_000_000 / number)), nil
}

func clampCharacteristic(value int, characteristic Characteristic) int {
	if characteristic.HasMin {
		value = maxInt(value, int(math.Round(characteristic.Min)))
	}
	if characteristic.HasMax {
		value = minInt(value, int(math.Round(characteristic.Max)))
	}
	return value
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func asFloat(value any) (float64, bool) {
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

func clampInt(value, min, max int) int {
	if value < min {
		return min
	}
	if value > max {
		return max
	}
	return value
}
