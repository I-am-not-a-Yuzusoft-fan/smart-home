package api_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device/mijialan"
)

// mijiaTransportPool 按绑定分配测试台灯，模拟「一台设备一个传输」的真实生命周期；
// 共享一个实例会在 rebind 关闭旧适配器时误伤其他物品。
type mijiaTransportPool struct {
	mu        sync.Mutex
	byBinding map[string]*mijialan.TestTransport
}

func newMijiaTransportPool() *mijiaTransportPool {
	return &mijiaTransportPool{byBinding: make(map[string]*mijialan.TestTransport)}
}

func (p *mijiaTransportPool) transport(binding device.Binding) *mijialan.TestTransport {
	p.mu.Lock()
	defer p.mu.Unlock()
	key := bindingKey(binding)
	transport := p.byBinding[key]
	if transport == nil {
		transport = mijialan.NewTestTransport()
		p.byBinding[key] = transport
	}
	return transport
}

func (p *mijiaTransportPool) get(binding device.Binding) *mijialan.TestTransport {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.byBinding[bindingKey(binding)]
}

// bindingKey 用 JSON 序列化（map key 有序）而不是 fmt.Sprint，避免不同绑定碰撞。
func bindingKey(binding device.Binding) string {
	raw, err := json.Marshal(binding)
	if err != nil {
		return fmt.Sprint(binding)
	}
	return string(raw)
}

func newMijiaServer(t *testing.T, pool *mijiaTransportPool, timeout time.Duration) http.Handler {
	t.Helper()
	simAdapter := device.NewSimulatorAdapter(10*time.Millisecond, 0)
	registry := device.NewRegistry()
	if err := registry.Register(device.NewSimulatorDriver(simAdapter)); err != nil {
		t.Fatalf("注册模拟器驱动失败: %v", err)
	}
	if err := registry.Register(mijialan.NewDriverWithTransport(func(binding device.Binding) mijialan.Transport {
		return pool.transport(binding)
	})); err != nil {
		t.Fatalf("注册 mijia-lan 驱动失败: %v", err)
	}
	multi := device.NewMultiAdapter(registry)
	t.Cleanup(func() {
		_ = multi.Close()
		_ = registry.Close()
	})
	return newTestServerWith(t, multi, timeout)
}

const mijiaItemTemplate = `{"typeKey":"mijia_desk_lamp","name":"%s","x":%d,"y":%d,` +
	`"attrs":{"binding":{"model":"MJTD01YL","deviceId":"test-lamp-1","ip":"192.168.1.20"}}}`

func testMijiaBinding() device.Binding {
	return device.Binding{"model": "MJTD01YL", "deviceId": "test-lamp-1", "ip": "192.168.1.20", "householdId": "00000000-0000-4000-8000-000000000001"}
}

type historyRow struct {
	CapabilityKey string    `json:"capabilityKey"`
	Value         any       `json:"value"`
	Source        string    `json:"source"`
	RecordedAt    time.Time `json:"recordedAt"`
}

func itemHistory(t *testing.T, h http.Handler, cookie *http.Cookie, itemID, key string) []historyRow {
	t.Helper()
	w := do(t, h, http.MethodGet, "/api/items/"+itemID+"/history?key="+key, "", cookie)
	if w.Code != http.StatusOK {
		t.Fatalf("读取状态历史应 200，实际 %d：%s", w.Code, w.Body.String())
	}
	var history []historyRow
	if err := json.Unmarshal(w.Body.Bytes(), &history); err != nil {
		t.Fatalf("历史响应不是合法 JSON：%v（%s）", err, w.Body.String())
	}
	return history
}

func stateForKey(t *testing.T, states []stateRow, key string) stateRow {
	t.Helper()
	for _, state := range states {
		if state.CapabilityKey == key {
			return state
		}
	}
	t.Fatalf("状态里没有能力项 %q：%+v", key, states)
	return stateRow{}
}

func sendMijiaCommand(t *testing.T, h http.Handler, cookie *http.Cookie, itemID, key, value string) (string, *httptest.ResponseRecorder) {
	t.Helper()
	requestID := uuid.NewString()
	return requestID, sendMijiaCommandWithID(t, h, cookie, itemID, requestID, key, value)
}

func sendMijiaCommandWithID(t *testing.T, h http.Handler, cookie *http.Cookie, itemID, requestID, key, value string) *httptest.ResponseRecorder {
	t.Helper()
	return do(t, h, http.MethodPost, "/api/items/"+itemID+"/commands",
		`{"capabilityKey":"`+key+`","value":`+value+`,"requestId":"`+requestID+`"}`, cookie)
}

func TestMijiaLampTypeTemplateIsAvailable(t *testing.T) {
	h := newMijiaServer(t, newMijiaTransportPool(), time.Second)
	admin := loginAs(t, h, "zhang")

	w := do(t, h, http.MethodGet, "/api/item-types", "", admin)
	if w.Code != http.StatusOK {
		t.Fatalf("读取类型模板应 200，实际 %d：%s", w.Code, w.Body.String())
	}
	var types []struct {
		Key          string `json:"key"`
		Name         string `json:"name"`
		Kind         string `json:"kind"`
		Driver       string `json:"driver"`
		Capabilities []struct {
			Key  string `json:"key"`
			Type string `json:"type"`
		} `json:"capabilities"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &types); err != nil {
		t.Fatalf("类型列表不是合法 JSON：%v", err)
	}
	for _, typ := range types {
		if typ.Key != "mijia_desk_lamp" {
			continue
		}
		if typ.Kind != "device" || typ.Driver != mijialan.DriverName {
			t.Fatalf("米家台灯类型应为 device/%s，实际 %+v", mijialan.DriverName, typ)
		}
		keys := make(map[string]string, len(typ.Capabilities))
		for _, capability := range typ.Capabilities {
			keys[capability.Key] = capability.Type
		}
		if keys["on"] != "bool" || keys["brightness"] != "number" || keys["color_temp"] != "number" {
			t.Fatalf("米家台灯能力项不对：%+v", typ.Capabilities)
		}
		return
	}
	t.Fatal("seed 里没有 mijia_desk_lamp 类型模板")
}

// TestMijiaLampVerticalChain 覆盖：类型模板 → 布放 → 命令 → 回读 → 状态/历史/日志/WS。
func TestMijiaLampVerticalChain(t *testing.T) {
	h := newMijiaServer(t, newMijiaTransportPool(), time.Second)
	admin := loginAs(t, h, "zhang")

	item := createItem(t, h, admin, fmt.Sprintf(mijiaItemTemplate, "米家台灯", 120, 120))
	t.Cleanup(func() { do(t, h, http.MethodDelete, "/api/items/"+item.ID, "", admin) })

	srv := httptest.NewServer(h)
	defer srv.Close()
	conn := dialWS(t, srv, admin)
	snapshot := readEnvelope(t, conn)

	commands := []struct {
		key  string
		raw  string
		want any
	}{
		{"on", "true", true},
		{"brightness", "60", float64(60)},
		{"color_temp", "5000", float64(5000)},
	}
	for i, command := range commands {
		requestID, w := sendMijiaCommand(t, h, admin, item.ID, command.key, command.raw)
		if w.Code != http.StatusAccepted {
			t.Fatalf("%s 命令应 202，实际 %d：%s", command.key, w.Code, w.Body.String())
		}
		row := commandLogOf(t, requestID)
		if row.Status != "ok" || row.Source != "manual" {
			t.Fatalf("%s 的操作记录应为 ok/manual，实际 %+v", command.key, row)
		}

		increment := readEnvelope(t, conn)
		if increment.Type != "state" || increment.Seq != snapshot.Seq+uint64(i+1) {
			t.Fatalf("第 %d 条广播应接在快照后，实际 type=%q seq=%d", i+1, increment.Type, increment.Seq)
		}
		var state wsState
		if err := json.Unmarshal(increment.Payload, &state); err != nil {
			t.Fatalf("增量 payload 解析失败: %v", err)
		}
		if state.CapabilityKey != command.key || state.Source != "device" {
			t.Fatalf("%s 广播应为 device，实际 %+v", command.key, state)
		}
		var got any
		if err := json.Unmarshal(state.Value, &got); err != nil {
			t.Fatalf("广播值解析失败: %v", err)
		}
		if !reflect.DeepEqual(got, command.want) {
			t.Fatalf("%s 广播值应为 %#v，实际 %#v", command.key, command.want, got)
		}
	}

	states := itemStates(t, h, admin, item.ID)
	for _, expectation := range []struct {
		key  string
		want any
	}{
		{"on", true},
		{"brightness", float64(60)},
		{"color_temp", float64(5000)},
	} {
		state := stateForKey(t, states, expectation.key)
		if state.Source != "device" {
			t.Fatalf("%s 状态来源应为 device，实际 %+v", expectation.key, state)
		}
		if state.UpdatedAt.IsZero() {
			t.Fatalf("%s 状态缺少更新时间：%+v", expectation.key, state)
		}
		if !reflect.DeepEqual(state.Value, expectation.want) {
			t.Fatalf("%s 状态值应为 %#v，实际 %#v", expectation.key, expectation.want, state.Value)
		}
	}

	onHistory := itemHistory(t, h, admin, item.ID, "on")
	if len(onHistory) != 1 || onHistory[0].Source != "device" || onHistory[0].Value != true {
		t.Fatalf("on 历史应有一条 device/true，实际 %+v", onHistory)
	}

	// 模拟器设备仍可同时工作，且不冒充设备回读：source 保持 manual。
	simID := "00000000-0000-4000-8000-000000000301"
	_, w := sendMijiaCommand(t, h, admin, simID, "on", "true")
	if w.Code != http.StatusAccepted {
		t.Fatalf("同一进程里的模拟器设备命令应 202，实际 %d：%s", w.Code, w.Body.String())
	}
	simOn := stateForKey(t, itemStates(t, h, admin, simID), "on")
	if simOn.Source != "manual" {
		t.Fatalf("模拟器没有回读，source 应保持 manual，实际 %+v", simOn)
	}
}

// TestMijiaLampFailureOnlyWritesCommandLog 覆盖离线/超时/未知能力：
// 失败只写 command_log，不改 capability_state、不写 state_history。
func TestMijiaLampFailureOnlyWritesCommandLog(t *testing.T) {
	pool := newMijiaTransportPool()
	h := newMijiaServer(t, pool, time.Second)
	admin := loginAs(t, h, "zhang")

	item := createItem(t, h, admin, fmt.Sprintf(mijiaItemTemplate, "米家台灯故障", 140, 140))
	t.Cleanup(func() { do(t, h, http.MethodDelete, "/api/items/"+item.ID, "", admin) })

	// 先成功一次，确保 MultiAdapter 已为该物品打开并缓存适配器。
	if _, w := sendMijiaCommand(t, h, admin, item.ID, "on", "true"); w.Code != http.StatusAccepted {
		t.Fatalf("准备命令应 202，实际 %d：%s", w.Code, w.Body.String())
	}
	before := itemStates(t, h, admin, item.ID)
	transport := pool.get(testMijiaBinding())
	if transport == nil {
		t.Fatal("首次命令后应已为该绑定创建测试传输")
	}

	transport.SetMode(mijialan.ModeOffline)
	offlineID, offline := sendMijiaCommand(t, h, admin, item.ID, "brightness", "30")
	if offline.Code != http.StatusServiceUnavailable || errorCode(t, offline) != "DEVICE_UNAVAILABLE" {
		t.Fatalf("离线应 503 DEVICE_UNAVAILABLE，实际 %d：%s", offline.Code, offline.Body.String())
	}
	row := commandLogOf(t, offlineID)
	if row.Status != "failed" || row.ErrorCode == nil || *row.ErrorCode != "DEVICE_UNAVAILABLE" {
		t.Fatalf("离线应写 failed + DEVICE_UNAVAILABLE，实际 %+v", row)
	}
	if history := itemHistory(t, h, admin, item.ID, "brightness"); len(history) != 0 {
		t.Fatalf("离线失败不应写状态历史，实际 %+v", history)
	}

	transport.SetMode(mijialan.ModeTimeout)
	timeoutID, timeout := sendMijiaCommand(t, h, admin, item.ID, "on", "false")
	if timeout.Code != http.StatusServiceUnavailable || errorCode(t, timeout) != "DEVICE_TIMEOUT" {
		t.Fatalf("超时应 503 DEVICE_TIMEOUT，实际 %d：%s", timeout.Code, timeout.Body.String())
	}
	row = commandLogOf(t, timeoutID)
	if row.Status != "timeout" || row.ErrorCode == nil || *row.ErrorCode != "DEVICE_TIMEOUT" {
		t.Fatalf("超时应写 timeout + DEVICE_TIMEOUT，实际 %+v", row)
	}
	if history := itemHistory(t, h, admin, item.ID, "on"); len(history) != 1 {
		t.Fatalf("超时失败不应追加状态历史，实际 %+v", history)
	}

	_, unknown := sendMijiaCommand(t, h, admin, item.ID, "fan_speed", `"high"`)
	if unknown.Code != http.StatusBadRequest || errorCode(t, unknown) != "VALIDATION_FAILED" {
		t.Fatalf("未知能力项应 400 VALIDATION_FAILED，实际 %d：%s", unknown.Code, unknown.Body.String())
	}

	after := itemStates(t, h, admin, item.ID)
	if !reflect.DeepEqual(stateMap(before), stateMap(after)) {
		t.Fatalf("失败命令不应改状态：before=%+v after=%+v", before, after)
	}
}

// TestMijiaLampIdempotentReplayReturnsReportedValue 守住 same requestId 两次返回同一个
// 设备回读值：brightness 0 会被协议收敛成 1，重放不能退回请求里的 0。
func TestMijiaLampIdempotentReplayReturnsReportedValue(t *testing.T) {
	h := newMijiaServer(t, newMijiaTransportPool(), time.Second)
	admin := loginAs(t, h, "zhang")
	item := createItem(t, h, admin, fmt.Sprintf(mijiaItemTemplate, "米家台灯重放", 160, 160))
	t.Cleanup(func() { do(t, h, http.MethodDelete, "/api/items/"+item.ID, "", admin) })

	requestID := uuid.NewString()
	first := sendMijiaCommandWithID(t, h, admin, item.ID, requestID, "brightness", "0")
	if first.Code != http.StatusAccepted {
		t.Fatalf("首次命令应 202，实际 %d：%s", first.Code, first.Body.String())
	}
	if value := commandResultValue(t, first); value != float64(1) {
		t.Fatalf("首次响应应返回设备回读值 1，实际 %#v", value)
	}

	replay := sendMijiaCommandWithID(t, h, admin, item.ID, requestID, "brightness", "0")
	if replay.Code != http.StatusAccepted {
		t.Fatalf("重放应 202，实际 %d：%s", replay.Code, replay.Body.String())
	}
	if value := commandResultValue(t, replay); value != float64(1) {
		t.Fatalf("重放应返回同一个回读值 1，实际 %#v", value)
	}
	state := stateForKey(t, itemStates(t, h, admin, item.ID), "brightness")
	if state.Value != float64(1) || state.Source != "device" {
		t.Fatalf("亮度状态应为 device/1，实际 %+v", state)
	}
}

func commandResultValue(t *testing.T, w *httptest.ResponseRecorder) any {
	t.Helper()
	var body struct {
		Value any `json:"value"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("命令响应不是合法 JSON：%v（%s）", err, w.Body.String())
	}
	return body.Value
}

// 未完成接入绑定的设备不能控制：命令在 Open 阶段被校验拦下，不写状态。
func TestMijiaLampWithoutBindingIsNotControllable(t *testing.T) {
	h := newMijiaServer(t, newMijiaTransportPool(), time.Second)
	admin := loginAs(t, h, "zhang")
	item := createItem(t, h, admin, `{"typeKey":"mijia_desk_lamp","name":"未接入台灯","x":200,"y":200}`)
	t.Cleanup(func() { do(t, h, http.MethodDelete, "/api/items/"+item.ID, "", admin) })

	requestID, w := sendMijiaCommand(t, h, admin, item.ID, "on", "true")
	if w.Code != http.StatusBadRequest || errorCode(t, w) != "VALIDATION_FAILED" {
		t.Fatalf("未绑定设备应 400 VALIDATION_FAILED，实际 %d：%s", w.Code, w.Body.String())
	}
	row := commandLogOf(t, requestID)
	if row.Status != "rejected" || row.ErrorCode == nil || *row.ErrorCode != "VALIDATION_FAILED" {
		t.Fatalf("未绑定设备应写 rejected + VALIDATION_FAILED，实际 %+v", row)
	}
	if state := stateForKey(t, itemStates(t, h, admin, item.ID), "on"); state.Value != false {
		t.Fatalf("未绑定设备不应改状态，实际 %+v", state)
	}
}

// 绑定字段类型错误是配置错误，应返回 400 VALIDATION_FAILED，而不是 503。
func TestMijiaLampInvalidBindingIsValidationFailed(t *testing.T) {
	h := newMijiaServer(t, newMijiaTransportPool(), time.Second)
	admin := loginAs(t, h, "zhang")
	item := createItem(t, h, admin, `{
	  "typeKey":"mijia_desk_lamp","name":"米家台灯坏绑定","x":180,"y":180,
	  "attrs":{"binding":{"model":42}}
	}`)
	t.Cleanup(func() { do(t, h, http.MethodDelete, "/api/items/"+item.ID, "", admin) })

	requestID, w := sendMijiaCommand(t, h, admin, item.ID, "on", "true")
	if w.Code != http.StatusBadRequest || errorCode(t, w) != "VALIDATION_FAILED" {
		t.Fatalf("非法绑定应 400 VALIDATION_FAILED，实际 %d：%s", w.Code, w.Body.String())
	}
	row := commandLogOf(t, requestID)
	if row.Status != "rejected" || row.ErrorCode == nil || *row.ErrorCode != "VALIDATION_FAILED" {
		t.Fatalf("非法绑定应写 rejected + VALIDATION_FAILED，实际 %+v", row)
	}
	if state := stateForKey(t, itemStates(t, h, admin, item.ID), "on"); state.Value != false {
		t.Fatalf("非法绑定不应改状态，实际 %+v", state)
	}
}

func stateMap(states []stateRow) map[string]any {
	out := make(map[string]any, len(states))
	for _, state := range states {
		out[state.CapabilityKey] = state.Value
	}
	return out
}
