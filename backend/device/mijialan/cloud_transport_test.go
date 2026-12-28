package mijialan

import (
	"context"
	"encoding/json"
	"path/filepath"
	"testing"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
)

type fakeCloudRPC struct {
	power  string
	bright int
	ct     int
	calls  []string
}

func (f *fakeCloudRPC) CallDeviceRPC(_ context.Context, _ CloudSession, _ string, method string, params any) (json.RawMessage, error) {
	f.calls = append(f.calls, method)
	switch method {
	case "set_power":
		if arr, ok := params.([]any); ok && len(arr) > 0 {
			if s, ok := arr[0].(string); ok {
				f.power = s
			}
		}
		return json.RawMessage(`["ok"]`), nil
	case "set_bright":
		if arr, ok := params.([]any); ok && len(arr) > 0 {
			if n, ok := arr[0].(int); ok {
				f.bright = n
			}
		}
		return json.RawMessage(`["ok"]`), nil
	case "set_ct_abx":
		if arr, ok := params.([]any); ok && len(arr) > 0 {
			if n, ok := arr[0].(int); ok {
				f.ct = n
			}
		}
		return json.RawMessage(`["ok"]`), nil
	case "get_prop":
		raw, _ := json.Marshal([]any{f.power, f.bright, f.ct})
		return raw, nil
	default:
		return nil, errMiIOUnavailable
	}
}

func TestCloudTransportProbeAndSend(t *testing.T) {
	store := NewFileCloudSessionStore(filepath.Join(t.TempDir(), "sessions.json"))
	binding := device.Binding{
		"model":    "yeelink.light.lamp4",
		"deviceId": "dev-cloud-1",
		"ip":       "192.168.1.99",
	}
	rpc := &fakeCloudRPC{power: "off", bright: 50, ct: 4000}
	tr := NewCloudTransport(binding, rpc, store)

	// 未保存云会话时探测返回 AUTH_FAILED
	res, err := tr.Probe(context.Background(), binding)
	if err != nil {
		t.Fatalf("unexpected probe error: %v", err)
	}
	if res.OK || res.Code != "AUTH_FAILED" {
		t.Fatalf("expected AUTH_FAILED without session, got %+v", res)
	}

	// 保存云会话后探测成功
	if err := store.SetSession("dev-cloud-1", CloudSession{
		Region:       "cn",
		UserID:       "10001",
		SSecurity:    "c2VjdXJpdHk=",
		ServiceToken: "token-abc",
	}); err != nil {
		t.Fatalf("SetSession failed: %v", err)
	}
	res, err = tr.Probe(context.Background(), binding)
	if err != nil || !res.OK {
		t.Fatalf("expected probe OK, got %+v, err=%v", res, err)
	}

	// 发送开关、亮度与色温命令并回读状态
	on := true
	bright := 80
	ct := 5000
	state, err := tr.Send(context.Background(), Command{
		Power:      &on,
		Brightness: &bright,
		ColorTemp:  &ct,
	})
	if err != nil {
		t.Fatalf("Send failed: %v", err)
	}
	if !state.Power || state.Brightness != 80 || state.ColorTemp != 5000 {
		t.Fatalf("unexpected state: %+v", state)
	}
}

func TestDriverPollStateReadOnly(t *testing.T) {
	store := NewFileCloudSessionStore(filepath.Join(t.TempDir(), "sessions.json"))
	if err := store.SetSession("dev-poll-1", CloudSession{
		Region:       "cn",
		UserID:       "10001",
		SSecurity:    "c2VjdXJpdHk=",
		ServiceToken: "token-abc",
	}); err != nil {
		t.Fatalf("SetSession failed: %v", err)
	}
	rpc := &fakeCloudRPC{power: "on", bright: 72, ct: 4200}
	drv := NewDriverWithTransport(func(b device.Binding) Transport {
		return NewCloudTransport(b, rpc, store)
	})
	var poller device.StatePoller = drv
	binding := device.Binding{
		"model":    "yeelink.light.lamp4",
		"deviceId": "dev-poll-1",
		"ip":       "192.168.4.2",
	}

	got, err := poller.PollState(context.Background(), binding)
	if err != nil {
		t.Fatalf("PollState failed: %v", err)
	}
	if got["on"] != true || got["brightness"] != 72 || got["color_temp"] != 4200 {
		t.Fatalf("unexpected polled state: %+v", got)
	}
	// 确认轮询仅发送只读 get_prop，不发任何写指令
	if len(rpc.calls) != 1 || rpc.calls[0] != "get_prop" {
		t.Fatalf("expected only get_prop call, got %v", rpc.calls)
	}

	// 模拟用户物理关灯后再次轮询
	rpc.power = "off"
	got2, err := poller.PollState(context.Background(), binding)
	if err != nil || got2["on"] != false {
		t.Fatalf("expected physical off to be detected, got %+v err=%v", got2, err)
	}
}
