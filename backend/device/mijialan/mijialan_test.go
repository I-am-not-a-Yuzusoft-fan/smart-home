package mijialan

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
)

func validBinding() device.Binding {
	return device.Binding{"model": "MJTD01YL", "deviceId": "test-lamp-1", "ip": "192.168.1.20"}
}

func dispatch(t *testing.T, adapter *Adapter, key string, value any) any {
	t.Helper()
	result, err := adapter.Dispatch(context.Background(), device.Command{
		RequestID: uuid.New(), ItemID: uuid.New(), CapabilityKey: key, Value: value,
	})
	if err != nil {
		t.Fatalf("能力项 %q 下发失败: %v", key, err)
	}
	reported, ok := result.(device.ReportedValue)
	if !ok {
		t.Fatalf("能力项 %q 应返回设备回读值，实际 %T %v", key, result, result)
	}
	return reported.Value
}

func TestAdapterMapsCapabilitiesAndReportsBack(t *testing.T) {
	transport := NewTestTransport()
	adapter := NewAdapter(transport)

	if got := dispatch(t, adapter, "on", true); got != true {
		t.Fatalf("on 回读应为 true，实际 %#v", got)
	}
	if state := transport.State(); !state.Power {
		t.Fatalf("测试设备应已开灯，实际 %+v", state)
	}
	if got := dispatch(t, adapter, "brightness", float64(60)); got != 60 {
		t.Fatalf("brightness 回读应为 60，实际 %#v", got)
	}
	if got := dispatch(t, adapter, "color_temp", float64(5000)); got != 5000 {
		t.Fatalf("color_temp 回读应为 5000，实际 %#v", got)
	}

	state := transport.State()
	if state.Brightness != 60 || state.ColorTemp != 5000 {
		t.Fatalf("测试设备状态未更新: %+v", state)
	}
}

func TestAdapterClampsProtocolUnits(t *testing.T) {
	transport := NewTestTransport()
	adapter := NewAdapter(transport)

	if got := dispatch(t, adapter, "brightness", float64(0)); got != 1 {
		t.Fatalf("brightness 0 应映射到协议最低档 1，实际 %#v", got)
	}
	if got := dispatch(t, adapter, "brightness", float64(120)); got != 100 {
		t.Fatalf("brightness 120 应收敛到 100，实际 %#v", got)
	}
	if got := dispatch(t, adapter, "color_temp", float64(2000)); got != 2700 {
		t.Fatalf("color_temp 2000 应收敛到 2700，实际 %#v", got)
	}
	if got := dispatch(t, adapter, "color_temp", float64(7000)); got != 6500 {
		t.Fatalf("color_temp 7000 应收敛到 6500，实际 %#v", got)
	}
}

func TestAdapterRejectsUnknownCapabilityAndBadValues(t *testing.T) {
	adapter := NewAdapter(NewTestTransport())

	_, err := adapter.Dispatch(context.Background(), device.Command{
		RequestID: uuid.New(), ItemID: uuid.New(), CapabilityKey: "fan_speed", Value: "high",
	})
	if err == nil || !strings.Contains(err.Error(), "不支持能力项") {
		t.Fatalf("未知能力项应被拒绝，实际 %v", err)
	}
	assertValidationError(t, err)

	for _, tc := range []struct {
		key   string
		value any
	}{
		{"on", "true"},
		{"brightness", "50"},
		{"color_temp", nil},
	} {
		if _, err := adapter.Dispatch(context.Background(), device.Command{
			RequestID: uuid.New(), ItemID: uuid.New(), CapabilityKey: tc.key, Value: tc.value,
		}); err == nil {
			t.Fatalf("能力项 %q 的错误值 %#v 应被拒绝", tc.key, tc.value)
		} else {
			assertValidationError(t, err)
		}
	}
}

func assertValidationError(t *testing.T, err error) {
	t.Helper()
	var validationErr *device.ValidationError
	if !errors.As(err, &validationErr) {
		t.Fatalf("应为 *device.ValidationError，实际 %T %v", err, err)
	}
}

func TestAdapterNormalizesOfflineAndTimeoutWithoutChangingState(t *testing.T) {
	transport := NewTestTransport()
	adapter := NewAdapter(transport)

	for _, tc := range []struct {
		mode Mode
		err  error
	}{
		{ModeOffline, device.ErrUnavailable},
		{ModeTimeout, device.ErrTimeout},
	} {
		transport.SetMode(tc.mode)
		_, err := adapter.Dispatch(context.Background(), device.Command{
			RequestID: uuid.New(), ItemID: uuid.New(), CapabilityKey: "on", Value: true,
		})
		if !errors.Is(err, tc.err) {
			t.Fatalf("%s 应归一化为 %v，实际 %v", tc.mode, tc.err, err)
		}
		if state := transport.State(); state.Power {
			t.Fatalf("%s 时不应改状态: %+v", tc.mode, state)
		}
	}
}

func TestDriverNameRegistryAndProbe(t *testing.T) {
	driver := NewDriver()
	if driver.Name() != DriverName {
		t.Fatalf("驱动名应为 %q，实际 %q", DriverName, driver.Name())
	}
	registry := device.NewRegistry()
	if err := registry.Register(driver); err != nil {
		t.Fatalf("注册 mijia-lan 驱动失败: %v", err)
	}
	if got, ok := registry.Get(DriverName); !ok || got.Name() != DriverName {
		t.Fatalf("注册表应能识别 %q: %v %v", DriverName, got, ok)
	}

	result, err := driver.Probe(context.Background(), validBinding())
	if err != nil || !result.OK {
		t.Fatalf("在线测试设备探测应成功，实际 %+v %v", result, err)
	}

	offline := NewDriverWithTransport(func(device.Binding) Transport {
		transport := NewTestTransport()
		transport.SetMode(ModeOffline)
		return transport
	})
	result, err = offline.Probe(context.Background(), validBinding())
	if err != nil || result.OK || result.Code != "DEVICE_UNAVAILABLE" {
		t.Fatalf("离线测试设备探测应区分 DEVICE_UNAVAILABLE，实际 %+v %v", result, err)
	}
}

func TestProbeClassifiesModelIPAndToken(t *testing.T) {
	tokens := staticTokens{"test-lamp-1": "good-token"}
	newDriver := func() *Driver {
		return NewDriverWithOptions(Options{
			Tokens: tokens,
			NewTransport: func(device.Binding) Transport {
				transport := NewTestTransport()
				transport.SetTokenStore(tokens)
				transport.SetValidToken("good-token")
				return transport
			},
		})
	}

	cases := []struct {
		name    string
		binding device.Binding
		code    string
		ok      bool
	}{
		{"success", validBinding(), "", true},
		{"unsupported model", device.Binding{"model": "unknown-model", "deviceId": "test-lamp-1", "ip": "192.168.1.20"}, "UNSUPPORTED_MODEL", false},
		{"invalid ip format", device.Binding{"model": "MJTD01YL", "deviceId": "test-lamp-1", "ip": "not-an-ip"}, "VALIDATION_FAILED", false},
		{"wrong token", device.Binding{"model": "MJTD01YL", "deviceId": "other-device", "ip": "192.168.1.20"}, "AUTH_FAILED", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			result, err := newDriver().Probe(context.Background(), tc.binding)
			if err != nil {
				t.Fatalf("探测不应返回内部错误: %v", err)
			}
			if result.OK != tc.ok || result.Code != tc.code {
				t.Fatalf("期望 ok=%v code=%q，实际 %+v", tc.ok, tc.code, result)
			}
		})
	}
}

func TestFileTokenStoreTrimsDeviceIDAndHidesMissing(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mijia-credentials.json")
	if err := os.WriteFile(path, []byte(`{"test-lamp-1":"good-token"}`), 0o600); err != nil {
		t.Fatalf("写临时凭据文件失败: %v", err)
	}
	store := NewFileTokenStore(path)
	if token, ok := store.Token("  test-lamp-1  "); !ok || token != "good-token" {
		t.Fatalf("deviceId 两侧空格应被忽略，实际 token=%q ok=%v", token, ok)
	}
	if _, ok := store.Token("missing"); ok {
		t.Fatal("不存在的 deviceId 不应取到 token")
	}
}

type staticTokens map[string]string

func (s staticTokens) Token(deviceID string) (string, bool) {
	token, ok := s[deviceID]
	return token, ok
}

func TestDriverRejectsCredentialInBinding(t *testing.T) {
	driver := NewDriver()
	_, err := driver.Open(context.Background(), device.Binding{"token": "super-secret-token"})
	if err == nil {
		t.Fatal("绑定里出现 token 应被拒绝")
	}
	assertValidationError(t, err)
	if strings.Contains(err.Error(), "super-secret-token") {
		t.Fatalf("错误信息不能回显凭据: %v", err)
	}
	if _, err := driver.Open(context.Background(), device.Binding{"model": 42}); err == nil {
		t.Fatal("绑定字段类型错误应被拒绝")
	} else {
		assertValidationError(t, err)
	}
	if _, err := driver.Open(context.Background(), device.Binding{
		"model": "mjctd02yl", "deviceId": "123", "ip": "192.168.1.20",
	}); err != nil {
		t.Fatalf("合法绑定应能打开适配器: %v", err)
	}
}
