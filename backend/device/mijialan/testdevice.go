package mijialan

import (
	"context"
	"net"
	"strings"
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

	// 测试用：只有设置了 validToken 才校验 token，方便本地零配置演示；
	// API/单测用 SetValidToken + TokenStore 模拟 token 缺失/错误。
	tokens     TokenStore
	validToken string
}

// supportedModels 是本地测试设备认可的型号。真实支持范围由 #80 按硬件核实。
var supportedModels = map[string]bool{
	"mjtd01yl":  true,
	"mjtd02yl":  true,
	"test-lamp": true,
}

// NewTestTransport 返回一台初始为关、亮度 50、色温 4500K 的测试台灯。
func NewTestTransport() *TestTransport {
	return &TestTransport{
		state: State{Power: false, Brightness: 50, ColorTemp: 4500},
		mode:  ModeOnline,
	}
}

// SetTokenStore 让测试设备按 deviceId 读取本地 token。
func (t *TestTransport) SetTokenStore(store TokenStore) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.tokens = store
}

// SetValidToken 开启测试 token 校验；空字符串表示不校验（本地演示）。
func (t *TestTransport) SetValidToken(token string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.validToken = token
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

func (t *TestTransport) Probe(_ context.Context, binding device.Binding) (device.ProbeResult, error) {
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
	}

	model, _ := binding["model"].(string)
	if !supportedModels[strings.ToLower(strings.TrimSpace(model))] {
		return device.ProbeResult{OK: false, Code: "UNSUPPORTED_MODEL", Message: "该型号不支持局域网控制"}, nil
	}
	ip, _ := binding["ip"].(string)
	if net.ParseIP(strings.TrimSpace(ip)) == nil {
		// 格式错误是输入问题，不是网络不可达；让向导提示改 IP，而不是去查网络。
		return device.ProbeResult{OK: false, Code: "VALIDATION_FAILED", Message: "IP 格式不正确"}, nil
	}
	if t.validToken != "" {
		deviceID, _ := binding["deviceId"].(string)
		hhID, _ := binding["householdId"].(string)
		hhID = strings.TrimSpace(hhID)
		token := ""
		if t.tokens != nil {
			if hhID != "" {
				var ok bool
				token, ok = t.tokens.Token(ScopedCredentialKey(hhID, deviceID))
				if !ok && hhID == defaultHouseholdUUIDStr {
					token, _ = t.tokens.Token(deviceID)
				}
			} else {
				token, _ = t.tokens.Token(deviceID)
			}
		}
		if token != t.validToken {
			return device.ProbeResult{OK: false, Code: "AUTH_FAILED", Message: "token 缺失或与本地配置不匹配"}, nil
		}
	}
	return device.ProbeResult{OK: true, Message: "测试设备可用"}, nil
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
