package api_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device/mijialan"
)

type staticTokenStore map[string]string

func (s staticTokenStore) Token(deviceID string) (string, bool) {
	token, ok := s[deviceID]
	return token, ok
}

func newProbeServer(t *testing.T, tokens staticTokenStore, validToken string) http.Handler {
	t.Helper()
	driver := mijialan.NewDriverWithOptions(mijialan.Options{
		Tokens: tokens,
		NewTransport: func(device.Binding) mijialan.Transport {
			transport := mijialan.NewTestTransport()
			transport.SetTokenStore(tokens)
			transport.SetValidToken(validToken)
			return transport
		},
	})
	simAdapter := device.NewSimulatorAdapter(10*time.Millisecond, 0)
	registry := device.NewRegistry()
	if err := registry.Register(device.NewSimulatorDriver(simAdapter)); err != nil {
		t.Fatalf("注册模拟器驱动失败: %v", err)
	}
	if err := registry.Register(driver); err != nil {
		t.Fatalf("注册 mijia-lan 驱动失败: %v", err)
	}
	multi := device.NewMultiAdapter(registry)
	t.Cleanup(func() {
		_ = multi.Close()
		_ = registry.Close()
	})
	return newTestServerWith(t, multi, time.Second)
}

func mijiaItemBody(t *testing.T, name string, x, y int, binding map[string]any) string {
	t.Helper()
	raw, err := json.Marshal(map[string]any{
		"typeKey": "mijia_desk_lamp",
		"name":    name,
		"x":       x,
		"y":       y,
		"attrs":   map[string]any{"binding": binding},
	})
	if err != nil {
		t.Fatalf("构造物品请求失败: %v", err)
	}
	return string(raw)
}

func probeBody(t *testing.T, binding map[string]any) string {
	t.Helper()
	raw, err := json.Marshal(map[string]any{"binding": binding})
	if err != nil {
		t.Fatalf("构造探测请求失败: %v", err)
	}
	return string(raw)
}

func validProbeBinding() map[string]any {
	return map[string]any{"model": "MJTD01YL", "deviceId": "test-lamp-1", "ip": "192.168.1.20"}
}

type probeResponseBody struct {
	OK      bool   `json:"ok"`
	Code    string `json:"code"`
	Message string `json:"message"`
}

func probeItem(t *testing.T, h http.Handler, cookie *http.Cookie, itemID, body string) (*httptest.ResponseRecorder, probeResponseBody) {
	t.Helper()
	w := do(t, h, http.MethodPost, "/api/items/"+itemID+"/probe", body, cookie)
	var result probeResponseBody
	if w.Code == http.StatusOK {
		if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
			t.Fatalf("探测响应不是合法 JSON: %v（%s）", err, w.Body.String())
		}
	}
	return w, result
}

func TestProbeClassifiesBindingFailures(t *testing.T) {
	h := newProbeServer(t, staticTokenStore{"test-lamp-1": "good-token"}, "good-token")
	admin := loginAs(t, h, "zhang")
	item := createItem(t, h, admin, mijiaItemBody(t, "探测台灯", 60, 60, validProbeBinding()))
	t.Cleanup(func() { do(t, h, http.MethodDelete, "/api/items/"+item.ID, "", admin) })

	cases := []struct {
		name    string
		binding map[string]any
		code    string
		ok      bool
	}{
		{"success", validProbeBinding(), "", true},
		{"unsupported model", map[string]any{"model": "unknown-model", "deviceId": "test-lamp-1", "ip": "192.168.1.20"}, "UNSUPPORTED_MODEL", false},
		{"invalid ip format", map[string]any{"model": "MJTD01YL", "deviceId": "test-lamp-1", "ip": "not-an-ip"}, "VALIDATION_FAILED", false},
		{"wrong token", map[string]any{"model": "MJTD01YL", "deviceId": "other-device", "ip": "192.168.1.20"}, "AUTH_FAILED", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			w, result := probeItem(t, h, admin, item.ID, probeBody(t, tc.binding))
			if w.Code != http.StatusOK {
				t.Fatalf("探测结果应 200，实际 %d：%s", w.Code, w.Body.String())
			}
			if result.OK != tc.ok || result.Code != tc.code {
				t.Fatalf("期望 ok=%v code=%q，实际 %+v", tc.ok, tc.code, result)
			}
		})
	}

	// 缺字段是接入配置错误，应 400 而不是探测失败 200。
	w, _ := probeItem(t, h, admin, item.ID, `{"binding":{"model":"MJTD01YL"}}`)
	if w.Code != http.StatusBadRequest || errorCode(t, w) != "VALIDATION_FAILED" {
		t.Fatalf("缺绑定字段应 400 VALIDATION_FAILED，实际 %d：%s", w.Code, w.Body.String())
	}
}

func TestProbeWritesNothingAndUsesStoredBinding(t *testing.T) {
	h := newProbeServer(t, staticTokenStore{"test-lamp-1": "good-token"}, "good-token")
	admin := loginAs(t, h, "zhang")
	item := createItem(t, h, admin, mijiaItemBody(t, "探测不写库", 80, 80, validProbeBinding()))
	t.Cleanup(func() { do(t, h, http.MethodDelete, "/api/items/"+item.ID, "", admin) })

	pool := openProbePool(t)
	before := probeSideEffects(t, pool)

	// 省略 binding：应使用物品已保存的 attrs.binding。
	w, result := probeItem(t, h, admin, item.ID, `{}`)
	if w.Code != http.StatusOK || !result.OK {
		t.Fatalf("已保存绑定应探测成功，实际 %d：%s", w.Code, w.Body.String())
	}

	after := probeSideEffects(t, pool)
	if before != after {
		t.Fatalf("探测不应写状态/历史/命令日志：before=%+v after=%+v", before, after)
	}
}

type sideEffects struct {
	Commands          int
	Histories         int
	StateMaxUpdatedAt time.Time
}

func openProbePool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("未设置 TEST_DATABASE_URL，跳过需要数据库的测试")
	}
	pool, err := pgxpool.New(context.Background(), dsn)
	if err != nil {
		t.Fatalf("连接数据库失败: %v", err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func probeSideEffects(t *testing.T, pool *pgxpool.Pool) sideEffects {
	t.Helper()
	var out sideEffects
	if err := pool.QueryRow(context.Background(), `SELECT count(*) FROM command_log`).Scan(&out.Commands); err != nil {
		t.Fatalf("统计命令日志失败: %v", err)
	}
	if err := pool.QueryRow(context.Background(), `SELECT count(*) FROM state_history`).Scan(&out.Histories); err != nil {
		t.Fatalf("统计状态历史失败: %v", err)
	}
	if err := pool.QueryRow(context.Background(), `SELECT COALESCE(max(updated_at), 'epoch') FROM capability_state`).Scan(&out.StateMaxUpdatedAt); err != nil {
		t.Fatalf("读取状态更新时间失败: %v", err)
	}
	return out
}

func TestProbeRejectsCredentialsAndNonNetworkTypes(t *testing.T) {
	h := newProbeServer(t, staticTokenStore{"test-lamp-1": "good-token"}, "good-token")
	admin := loginAs(t, h, "zhang")
	member := loginAs(t, h, "li")
	item := createItem(t, h, admin, mijiaItemBody(t, "凭据探测", 100, 100, validProbeBinding()))
	t.Cleanup(func() { do(t, h, http.MethodDelete, "/api/items/"+item.ID, "", admin) })

	secret := "super-secret-token"
	body := probeBody(t, map[string]any{
		"model": "MJTD01YL", "deviceId": "test-lamp-1", "ip": "192.168.1.20", "token": secret,
	})
	w := do(t, h, http.MethodPost, "/api/items/"+item.ID+"/probe", body, admin)
	if w.Code != http.StatusBadRequest || errorCode(t, w) != "VALIDATION_FAILED" {
		t.Fatalf("带 token 的探测应 400 VALIDATION_FAILED，实际 %d：%s", w.Code, w.Body.String())
	}
	if strings.Contains(w.Body.String(), secret) {
		t.Fatalf("探测错误不能回显凭据：%s", w.Body.String())
	}

	if w := do(t, h, http.MethodPost, "/api/items/"+item.ID+"/probe",
		probeBody(t, validProbeBinding()), member); w.Code != http.StatusForbidden {
		t.Fatalf("member 不应能探测，实际 %d：%s", w.Code, w.Body.String())
	}
	if w := do(t, h, http.MethodPatch, "/api/items/"+item.ID,
		`{"attrs":{"binding":{"model":"MJTD01YL","deviceId":"x","ip":"192.168.1.2"}}}`, member); w.Code != http.StatusForbidden {
		t.Fatalf("member 不应能改绑定，实际 %d：%s", w.Code, w.Body.String())
	}
	// attrs 是整对象替换：发 {} 也不能清掉已有绑定。
	if w := do(t, h, http.MethodPatch, "/api/items/"+item.ID, `{"attrs":{}}`, member); w.Code != http.StatusForbidden {
		t.Fatalf("member 不应能清空绑定，实际 %d：%s", w.Code, w.Body.String())
	}

	furniture := createItem(t, h, admin, `{"typeKey":"sofa","name":"探测家具","x":120,"y":120}`)
	t.Cleanup(func() { do(t, h, http.MethodDelete, "/api/items/"+furniture.ID, "", admin) })
	if w := do(t, h, http.MethodPost, "/api/items/"+furniture.ID+"/probe",
		`{"binding":{}}`, admin); w.Code != http.StatusBadRequest {
		t.Fatalf("家具不应能探测，实际 %d：%s", w.Code, w.Body.String())
	}

	// seed 里的模拟器设备不需要网络探测。
	if w := do(t, h, http.MethodPost, "/api/items/00000000-0000-4000-8000-000000000301/probe",
		`{"binding":{}}`, admin); w.Code != http.StatusBadRequest {
		t.Fatalf("模拟器设备不应走网络探测，实际 %d：%s", w.Code, w.Body.String())
	}
}

// 同一类型模板可绑定多台不同设备；绑定存在 item.attrs.binding，token 不进入 attrs。
func TestBindingSaveForMultipleMijiaItems(t *testing.T) {
	h := newProbeServer(t, staticTokenStore{}, "")
	admin := loginAs(t, h, "zhang")

	first := createItem(t, h, admin, mijiaItemBody(t, "台灯 A", 140, 140, map[string]any{
		"model": "MJTD01YL", "deviceId": "lamp-a", "ip": "192.168.1.31",
	}))
	t.Cleanup(func() { do(t, h, http.MethodDelete, "/api/items/"+first.ID, "", admin) })
	second := createItem(t, h, admin, mijiaItemBody(t, "台灯 B", 160, 160, map[string]any{
		"model": "MJTD01YL", "deviceId": "lamp-b", "ip": "192.168.1.32",
	}))
	t.Cleanup(func() { do(t, h, http.MethodDelete, "/api/items/"+second.ID, "", admin) })

	updated := do(t, h, http.MethodPatch, "/api/items/"+second.ID,
		`{"attrs":{"binding":{"model":"MJTD02YL","deviceId":"lamp-b","ip":"192.168.1.42"}}}`, admin)
	if updated.Code != http.StatusOK {
		t.Fatalf("保存绑定应 200，实际 %d：%s", updated.Code, updated.Body.String())
	}
	var saved itemResponse
	if err := json.Unmarshal(updated.Body.Bytes(), &saved); err != nil {
		t.Fatalf("更新响应不是 JSON：%v", err)
	}
	binding, ok := saved.Attrs["binding"].(map[string]any)
	if !ok || binding["deviceId"] != "lamp-b" || binding["ip"] != "192.168.1.42" {
		t.Fatalf("绑定未按物品保存：%+v", saved.Attrs)
	}
	for key := range binding {
		if strings.EqualFold(key, "token") {
			t.Fatalf("token 不应进入 item.attrs：%+v", binding)
		}
	}

	items := listItems(t, h, admin, "?q=台灯")
	byName := make(map[string]itemResponse, len(items))
	for _, row := range items {
		byName[row.Name] = row
	}
	if _, ok := byName["台灯 A"]; !ok {
		t.Fatalf("列表里找不到台灯 A：%+v", items)
	}
}

func TestProbeUnknownItemOrInvalidBody(t *testing.T) {
	h := newProbeServer(t, staticTokenStore{}, "")
	admin := loginAs(t, h, "zhang")

	if w := do(t, h, http.MethodPost,
		"/api/items/99999999-0000-4000-8000-000000000999/probe", `{"binding":{}}`, admin); w.Code != http.StatusNotFound {
		t.Fatalf("不存在的物品应 404，实际 %d", w.Code)
	}
	item := createItem(t, h, admin, mijiaItemBody(t, "坏请求", 180, 180, validProbeBinding()))
	t.Cleanup(func() { do(t, h, http.MethodDelete, "/api/items/"+item.ID, "", admin) })
	if w := do(t, h, http.MethodPost, "/api/items/"+item.ID+"/probe", `{"unknown":true}`, admin); w.Code != http.StatusBadRequest {
		t.Fatalf("未知字段应 400，实际 %d：%s", w.Code, w.Body.String())
	}
}
