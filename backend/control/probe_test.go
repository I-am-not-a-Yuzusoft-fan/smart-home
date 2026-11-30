package control_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
)

type probeErrorAdapter struct {
	err error
}

func (a *probeErrorAdapter) Dispatch(context.Context, device.Command) (any, error) {
	return nil, a.err
}

func (a *probeErrorAdapter) Probe(context.Context, string, device.Binding) (device.ProbeResult, error) {
	return device.ProbeResult{}, a.err
}

func TestProbeMapsDeviceErrorsToExistingCodes(t *testing.T) {
	cases := []struct {
		name string
		err  error
		code string
	}{
		{"timeout", device.ErrTimeout, "DEVICE_TIMEOUT"},
		{"unavailable", device.ErrUnavailable, "DEVICE_UNAVAILABLE"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			handler := control.NewCommandHandler(nil, &probeErrorAdapter{err: tc.err}, time.Second)
			_, err := handler.Probe(context.Background(), "mijia-lan", nil)
			var commandErr *control.CommandError
			if !errors.As(err, &commandErr) || commandErr.Code != tc.code {
				t.Fatalf("Probe 应映射为 %s，实际 %v", tc.code, err)
			}
		})
	}
}
