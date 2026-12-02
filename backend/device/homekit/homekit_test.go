package homekit

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/shabunin/hkontroller"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
)

type fakeAccessory struct {
	id     string
	name   string
	ip     string
	paired bool
}

type fakeClient struct {
	accessories []fakeAccessory
	pairErr     error
	openErr     error
	pairCodes   []string
	opened      int
}

func (f *fakeClient) Discover(context.Context, time.Duration, func(Accessory) bool) ([]Accessory, error) {
	out := make([]Accessory, 0, len(f.accessories))
	for _, accessory := range f.accessories {
		out = append(out, Accessory{
			ID: accessory.id, Name: accessory.name, IP: accessory.ip, Port: 80, Paired: accessory.paired,
		})
	}
	return out, nil
}

func (f *fakeClient) Pair(_ context.Context, accessoryID, setupCode string) (Accessory, error) {
	f.pairCodes = append(f.pairCodes, setupCode)
	if f.pairErr != nil {
		return Accessory{}, f.pairErr
	}
	return Accessory{ID: accessoryID, Paired: true}, nil
}

func (f *fakeClient) Open(context.Context, string) (Session, error) {
	f.opened++
	if f.openErr != nil {
		return nil, f.openErr
	}
	return &fakeSession{values: map[uint64]any{}}, nil
}

func (f *fakeClient) Close() error { return nil }

type fakeSession struct {
	values    map[uint64]any
	lightbulb Lightbulb
	bulbErr   error
	writeErr  error
	readErr   error
	closed    bool
}

func (s *fakeSession) Lightbulb(context.Context) (Lightbulb, error) {
	if s.bulbErr != nil {
		return Lightbulb{}, s.bulbErr
	}
	return s.lightbulb, nil
}

func (s *fakeSession) Read(_ context.Context, characteristic Characteristic) (any, error) {
	if s.readErr != nil {
		return nil, s.readErr
	}
	return s.values[characteristic.Iid], nil
}

func (s *fakeSession) Write(_ context.Context, characteristic Characteristic, value any) error {
	if s.writeErr != nil {
		return s.writeErr
	}
	s.values[characteristic.Iid] = value
	return nil
}

func (s *fakeSession) Close() error {
	s.closed = true
	return nil
}

func TestClassifyPairVerifyErrorMapsToAuthFailed(t *testing.T) {
	verifyErr := &hkontroller.PairVerifyError{}
	classified := classifyPairError(verifyErr)
	if !errors.Is(classified, errAuthFailed) {
		t.Fatalf("PairVerifyError 应归一化为 errAuthFailed，实际 %v", classified)
	}
	if errors.Is(classified, device.ErrUnavailable) {
		t.Fatalf("PairVerifyError 不应被误判为 ErrUnavailable，实际 %v", classified)
	}

	client := &fakeClient{
		accessories: []fakeAccessory{{id: "AA:BB:CC:DD:EE:FF", ip: "192.168.4.2", paired: true}},
		openErr:     classified,
	}
	drv := NewDriver(client)
	outcome, err := drv.Probe(context.Background(), device.Binding{
		"accessoryId": "AA:BB:CC:DD:EE:FF",
		"ip":          "192.168.4.2",
	})
	if err != nil {
		t.Fatalf("Probe 不应返回系统错误: %v", err)
	}
	if outcome.OK || outcome.Code != "AUTH_FAILED" {
		t.Fatalf("PairVerify 失败应返回 AUTH_FAILED，实际 %+v", outcome)
	}
}

func testLightbulb() Lightbulb {
	return Lightbulb{
		On:           Characteristic{Aid: 1, Iid: 10},
		Brightness:   Characteristic{Aid: 1, Iid: 11, Min: 0, Max: 100, HasMin: true, HasMax: true},
		ColorTemp:    Characteristic{Aid: 1, Iid: 12, Min: 140, Max: 500, HasMin: true, HasMax: true},
		HasColorTemp: true,
	}
}

func TestCharacteristicOfUsesAccessoryAid(t *testing.T) {
	// service 里的 CharacteristicDescription 只带 iid；aid 必须从 accessory 补。
	characteristic := characteristicOf(&hkontroller.CharacteristicDescription{Iid: 12, Permissions: []string{"pr", "pw"}}, 7)
	if characteristic.Aid != 7 || characteristic.Iid != 12 {
		t.Fatalf("特征引用应为 7.12，实际 %d.%d", characteristic.Aid, characteristic.Iid)
	}
	if characteristic.RequiresResponse {
		t.Fatal("没有 wr 权限不应要求 write-response")
	}
	withResponse := characteristicOf(&hkontroller.CharacteristicDescription{Iid: 13, Permissions: []string{"pr", "wr"}}, 7)
	if !withResponse.RequiresResponse {
		t.Fatal("wr 权限应要求 write-response")
	}
}

func TestAdapterMapsCapabilitiesAndReadsBack(t *testing.T) {
	session := &fakeSession{lightbulb: testLightbulb(), values: map[uint64]any{}}
	adapter := &Adapter{session: session, bulb: session.lightbulb}

	report := func(key string, value any) any {
		t.Helper()
		raw, err := adapter.Dispatch(context.Background(), device.Command{
			CapabilityKey: key, Value: value, ItemID: [16]byte{1}, RequestID: [16]byte{2},
		})
		if err != nil {
			t.Fatalf("%s 下发失败: %v", key, err)
		}
		reported, ok := raw.(device.ReportedValue)
		if !ok {
			t.Fatalf("%s 应返回 ReportedValue，实际 %T", key, raw)
		}
		return reported.Value
	}

	if got := report("on", true); got != true {
		t.Fatalf("on 回读应为 true，实际 %#v", got)
	}
	if got := report("brightness", float64(60)); got != 60 {
		t.Fatalf("brightness 回读应为 60，实际 %#v", got)
	}
	// HomeKit ColorTemperature 默认单位是 mireds：4000K -> 250 mired -> 4000K。
	if got := report("color_temp", float64(4000)); got != 4000 {
		t.Fatalf("color_temp 回读应为 4000K，实际 %#v", got)
	}
	if got := session.values[12]; got != 250 {
		t.Fatalf("写入 HomeKit 的色温应为 250 mired，实际 %#v", got)
	}
}

func TestAdapterRejectsUnknownAndUnsupportedCapabilities(t *testing.T) {
	bulb := testLightbulb()
	adapter := &Adapter{session: &fakeSession{lightbulb: bulb, values: map[uint64]any{}}, bulb: bulb}

	for _, tc := range []struct {
		key   string
		value any
	}{
		{"fan_speed", "high"},
		{"on", "true"},
		{"brightness", "50"},
		{"color_temp", float64(-1)},
	} {
		if _, err := adapter.Dispatch(context.Background(), device.Command{
			CapabilityKey: tc.key, Value: tc.value,
		}); err == nil {
			t.Fatalf("能力项 %q 的错误值 %#v 应被拒绝", tc.key, tc.value)
		}
	}

	noColorTemp := bulb
	noColorTemp.HasColorTemp = false
	adapter = &Adapter{session: &fakeSession{lightbulb: noColorTemp, values: map[uint64]any{}}, bulb: noColorTemp}
	if _, err := adapter.Dispatch(context.Background(), device.Command{
		CapabilityKey: "color_temp", Value: float64(4000),
	}); err == nil || !strings.Contains(err.Error(), "不支持色温") {
		t.Fatalf("不支持色温应明确失败，实际 %v", err)
	}
}

func TestAdapterPreservesTransportErrors(t *testing.T) {
	bulb := testLightbulb()
	session := &fakeSession{lightbulb: bulb, values: map[uint64]any{}, writeErr: device.ErrTimeout}
	adapter := &Adapter{session: session, bulb: bulb}
	_, err := adapter.Dispatch(context.Background(), device.Command{CapabilityKey: "on", Value: true})
	if !errors.Is(err, device.ErrTimeout) {
		t.Fatalf("传输超时应保留 ErrTimeout，实际 %v", err)
	}
}

func TestDriverProbeStates(t *testing.T) {
	driver := NewDriver(&fakeClient{})
	if result, err := driver.Probe(context.Background(), device.Binding{"ip": "192.168.4.2"}); err != nil || result.OK || result.Code != "DEVICE_UNAVAILABLE" {
		t.Fatalf("未发现配件应 DEVICE_UNAVAILABLE，实际 %+v %v", result, err)
	}

	driver = NewDriver(&fakeClient{accessories: []fakeAccessory{{id: "AA", name: "Lamp", ip: "192.168.4.2"}}})
	if result, err := driver.Probe(context.Background(), device.Binding{"ip": "192.168.4.2"}); err != nil || result.OK || result.Code != "PAIRING_REQUIRED" {
		t.Fatalf("未配对应 PAIRING_REQUIRED，实际 %+v %v", result, err)
	}

	driver = NewDriver(&fakeClient{accessories: []fakeAccessory{{id: "AA", name: "Lamp", ip: "192.168.4.2", paired: true}}, openErr: errors.New("auth")})
	if result, err := driver.Probe(context.Background(), device.Binding{"accessoryId": "AA"}); err != nil || result.OK || result.Code != "AUTH_FAILED" {
		t.Fatalf("连接/验证失败应 AUTH_FAILED，实际 %+v %v", result, err)
	}

	driver = NewDriver(&fakeClient{accessories: []fakeAccessory{{id: "AA", name: "Lamp", ip: "192.168.4.2", paired: true}}, openErr: device.ErrTimeout})
	if result, err := driver.Probe(context.Background(), device.Binding{"accessoryId": "AA"}); err != nil || result.OK || result.Code != "DEVICE_TIMEOUT" {
		t.Fatalf("连接超时应 DEVICE_TIMEOUT，实际 %+v %v", result, err)
	}

	driver = NewDriver(&fakeClient{accessories: []fakeAccessory{{id: "AA", name: "Lamp", ip: "192.168.4.2", paired: true}}})
	if result, err := driver.Probe(context.Background(), device.Binding{"name": "Lamp"}); err != nil || !result.OK {
		t.Fatalf("已配对可用配件应成功，实际 %+v %v", result, err)
	}
}

func TestDriverPairDoesNotEchoSetupCode(t *testing.T) {
	const code = "11122333"
	driver := NewDriver(&fakeClient{
		accessories: []fakeAccessory{{id: "AA", name: "Lamp", ip: "192.168.4.2"}},
		pairErr:     errors.New("rejected"),
	})
	result, err := driver.Pair(context.Background(), device.Binding{"ip": "192.168.4.2"}, code)
	if err != nil || result.OK || result.Code != "AUTH_FAILED" {
		t.Fatalf("配对失败应 AUTH_FAILED，实际 %+v %v", result, err)
	}
	if strings.Contains(result.Message, code) {
		t.Fatalf("配对结果不能回显设置码: %+v", result)
	}

	if result, err := driver.Pair(context.Background(), device.Binding{"ip": "192.168.4.2"}, "123"); err != nil || result.Code != "VALIDATION_FAILED" {
		t.Fatalf("设置码位数错误应 VALIDATION_FAILED，实际 %+v %v", result, err)
	}
	if _, err := driver.Pair(context.Background(), device.Binding{"setupCode": code, "ip": "192.168.4.2"}, code); err == nil {
		t.Fatal("绑定里出现设置码应被拒绝")
	}

	timeoutDriver := NewDriver(&fakeClient{
		accessories: []fakeAccessory{{id: "AA", name: "Lamp", ip: "192.168.4.2"}},
		pairErr:     device.ErrTimeout,
	})
	if result, err := timeoutDriver.Pair(context.Background(), device.Binding{"ip": "192.168.4.2"}, code); err != nil || result.Code != "DEVICE_TIMEOUT" {
		t.Fatalf("配对超时应 DEVICE_TIMEOUT，实际 %+v %v", result, err)
	}
}

func TestDriverOpenRequiresPairing(t *testing.T) {
	driver := NewDriver(&fakeClient{accessories: []fakeAccessory{{id: "AA", name: "Lamp", ip: "192.168.4.2"}}})
	_, err := driver.Open(context.Background(), device.Binding{"accessoryId": "AA"})
	var validationErr *device.ValidationError
	if !errors.As(err, &validationErr) {
		t.Fatalf("未配对 Open 应返回 ValidationError，实际 %v", err)
	}
	if _, err := driver.Open(context.Background(), device.Binding{}); err == nil {
		t.Fatal("缺少 selector 的绑定应被拒绝")
	}
}
