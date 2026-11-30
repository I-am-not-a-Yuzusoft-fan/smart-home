package mijialan

import (
	"context"
	"sync"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
)

// Mode 是本地测试设备的可模拟状态。
type Mode string

const (
	ModeOnline  Mode = "online"
	ModeOffline Mode = "offline"
	ModeTimeout Mode = "timeout"
)

// TestTransport 是进程内的米家台灯替身：保存状态、回读、模拟离线与超时。
//
// 它不是真实硬件，也不走网络；演示与 CI 靠它跑通完整链路。
type TestTransport struct {
	mu     sync.Mutex
	state  State
	mode   Mode
	closed bool
}

// NewTestTransport 返回一台初始为关、亮度 50、色温 4500K 的测试台灯。
func NewTestTransport() *TestTransport {
	return &TestTransport{
		state: State{Power: false, Brightness: 50, ColorTemp: 4500},
		mode:  ModeOnline,
	}
}

// SetMode 切换在线/离线/超时，供演示与测试失败路径。
func (t *TestTransport) SetMode(mode Mode) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.mode = mode
}

// Mode 返回当前模拟状态。
func (t *TestTransport) Mode() Mode {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.mode
}

// State 返回测试设备当前回报值。
func (t *TestTransport) State() State {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.state
}

func (t *TestTransport) Probe(_ context.Context, _ device.Binding) (device.ProbeResult, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed {
		return device.ProbeResult{OK: false, Code: "DEVICE_UNAVAILABLE", Message: "测试设备已关闭"}, nil
	}
	switch t.mode {
	case ModeOffline:
		return device.ProbeResult{OK: false, Code: "DEVICE_UNAVAILABLE", Message: "测试设备离线"}, nil
	case ModeTimeout:
		return device.ProbeResult{OK: false, Code: "DEVICE_TIMEOUT", Message: "测试设备没有响应"}, nil
	default:
		return device.ProbeResult{OK: true, Message: "测试设备可用"}, nil
	}
}

func (t *TestTransport) Send(ctx context.Context, command Command) (State, error) {
	if err := ctx.Err(); err != nil {
		return State{}, device.ErrTimeout
	}

	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed {
		return State{}, device.ErrUnavailable
	}
	switch t.mode {
	case ModeOffline:
		return State{}, device.ErrUnavailable
	case ModeTimeout:
		return State{}, device.ErrTimeout
	}

	if command.Power != nil {
		t.state.Power = *command.Power
	}
	if command.Brightness != nil {
		t.state.Brightness = clamp(*command.Brightness, 1, 100)
	}
	if command.ColorTemp != nil {
		t.state.ColorTemp = clamp(*command.ColorTemp, 2700, 6500)
	}
	return t.state, nil
}

func (t *TestTransport) Close() error {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.closed = true
	return nil
}

func clamp(value, min, max int) int {
	if value < min {
		return min
	}
	if value > max {
		return max
	}
	return value
}
