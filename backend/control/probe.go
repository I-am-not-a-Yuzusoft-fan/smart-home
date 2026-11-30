package control

import (
	"context"
	"errors"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
)

// ProbeOutcome 是控制层对外的连接探测视图（隔离接口层与设备层）。
type ProbeOutcome struct {
	OK      bool
	Code    string
	Message string
}

type driverProber interface {
	Probe(ctx context.Context, driver string, binding device.Binding) (device.ProbeResult, error)
}

// Probe 是配置/诊断入口，不是业务命令：不写状态、历史或命令日志。
func (h *Handler) Probe(ctx context.Context, driver string, binding map[string]any) (ProbeOutcome, error) {
	prober, ok := h.adapter.(driverProber)
	if !ok {
		return ProbeOutcome{}, &CommandError{Code: "DEVICE_UNAVAILABLE", Message: "当前设备层不支持连接探测"}
	}
	probeCtx, cancel := context.WithTimeout(ctx, h.timeout)
	defer cancel()
	result, err := prober.Probe(probeCtx, driver, device.Binding(binding))
	if err != nil {
		var validationErr *device.ValidationError
		switch {
		case errors.As(err, &validationErr):
			return ProbeOutcome{}, &CommandError{Code: "VALIDATION_FAILED", Message: validationErr.Message}
		case errors.Is(err, device.ErrTimeout) || errors.Is(err, context.DeadlineExceeded):
			return ProbeOutcome{}, &CommandError{Code: "DEVICE_TIMEOUT", Message: "设备没有响应，请稍后重试"}
		case errors.Is(err, device.ErrUnavailable):
			return ProbeOutcome{}, &CommandError{Code: "DEVICE_UNAVAILABLE", Message: "设备不可用"}
		default:
			return ProbeOutcome{}, err
		}
	}
	return ProbeOutcome{OK: result.OK, Code: result.Code, Message: result.Message}, nil
}
