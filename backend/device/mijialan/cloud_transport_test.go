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
