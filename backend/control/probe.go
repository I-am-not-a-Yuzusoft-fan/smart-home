package control

import (
	"context"
	"errors"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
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

type driverPairer interface {
	Pair(ctx context.Context, driver string, binding device.Binding, setupCode string) (device.ProbeResult, error)
}

// Probe 是配置/诊断入口，不是业务命令：不写状态、历史或命令日志。
func (h *Handler) Probe(ctx context.Context, driver string, binding map[string]any) (ProbeOutcome, error) {
	prober, ok := h.adapter.(driverProber)
	if !ok {
		return ProbeOutcome{}, &CommandError{Code: "DEVICE_UNAVAILABLE", Message: "当前设备层不支持连接探测"}
	}
	probeCtx, cancel := context.WithTimeout(ctx, h.timeout)
	defer cancel()
	if err := h.verifyDiagnosticBinding(probeCtx, driver, binding); err != nil {
		return ProbeOutcome{}, err
	}
	result, err := prober.Probe(probeCtx, driver, scopedBinding(binding, store.HouseholdFrom(ctx)))
	if err != nil {
		return ProbeOutcome{}, mapProbeError(err)
	}
	return ProbeOutcome{OK: result.OK, Code: result.Code, Message: result.Message}, nil
}

// Pair 是 HomeKit 等需要一次性配对的驱动的诊断入口；setupCode 不落库/不回显。
func (h *Handler) Pair(ctx context.Context, driver string, binding map[string]any, setupCode string) (ProbeOutcome, error) {
	pairer, ok := h.adapter.(driverPairer)
	if !ok {
		return ProbeOutcome{}, &CommandError{Code: "DEVICE_UNAVAILABLE", Message: "当前设备层不支持配对"}
	}
	pairCtx, cancel := context.WithTimeout(ctx, h.timeout)
	defer cancel()
	if err := h.verifyDiagnosticBinding(pairCtx, driver, binding); err != nil {
		return ProbeOutcome{}, err
	}
	result, err := pairer.Pair(pairCtx, driver, scopedBinding(binding, store.HouseholdFrom(ctx)), setupCode)
	if err != nil {
		return ProbeOutcome{}, mapProbeError(err)
	}
	return ProbeOutcome{OK: result.OK, Code: result.Code, Message: result.Message}, nil
}

func mapProbeError(err error) error {
	var validationErr *device.ValidationError
	switch {
	case errors.As(err, &validationErr):
		return &CommandError{Code: "VALIDATION_FAILED", Message: validationErr.Message}
	case errors.Is(err, device.ErrTimeout) || errors.Is(err, context.DeadlineExceeded):
		return &CommandError{Code: "DEVICE_TIMEOUT", Message: "设备没有响应，请稍后重试"}
	case errors.Is(err, device.ErrUnavailable):
		return &CommandError{Code: "DEVICE_UNAVAILABLE", Message: "设备不可用"}
	default:
		return err
	}
}
