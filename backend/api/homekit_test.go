package api_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device/homekit"
)

type fakeHomekitClient struct {
	mu          sync.Mutex
	accessories []homekit.Accessory
	session     *fakeHomekitSession
	pairErr     error
	pairCodes   []string
}

func (f *fakeHomekitClient) Discover(context.Context, time.Duration, func(homekit.Accessory) bool) ([]homekit.Accessory, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]homekit.Accessory, len(f.accessories))
	copy(out, f.accessories)
	return out, nil
}

func (f *fakeHomekitClient) Pair(_ context.Context, accessoryID, setupCode string) (homekit.Accessory, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.pairCodes = append(f.pairCodes, setupCode)
	if f.pairErr != nil {
		return homekit.Accessory{}, f.pairErr
	}
	for i := range f.accessories {
		if f.accessories[i].ID == accessoryID {
			f.accessories[i].Paired = true
			return f.accessories[i], nil
		}
	}
	return homekit.Accessory{ID: accessoryID, Paired: true}, nil
}

func (f *fakeHomekitClient) Open(context.Context, string) (homekit.Session, error) {
	return f.session, nil
}

func (f *fakeHomekitClient) Close() error { return nil }

type fakeHomekitSession struct {
	mu     sync.Mutex
	values map[uint64]any
}

func (s *fakeHomekitSession) Lightbulb(context.Context) (homekit.Lightbulb, error) {
	return homekit.Lightbulb{
		On:           homekit.Characteristic{Aid: 1, Iid: 10},
		Brightness:   homekit.Characteristic{Aid: 1, Iid: 11, Min: 0, Max: 100, HasMin: true, HasMax: true},
		ColorTemp:    homekit.Characteristic{Aid: 1, Iid: 12, Min: 140, Max: 500, HasMin: true, HasMax: true},
		HasColorTemp: true,
	}, nil
}

func (s *fakeHomekitSession) Read(_ context.Context, characteristic homekit.Characteristic) (any, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.values[characteristic.Iid], nil
}

func (s *fakeHomekitSession) Write(_ context.Context, characteristic homekit.Characteristic, value any) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.values[characteristic.Iid] = value
	return nil
}

func (s *fakeHomekitSession) Close() error { return nil }

func newHomekitServer(t *testing.T, client homekit.Client) http.Handler {
	t.Helper()
	simAdapter := device.NewSimulatorAdapter(10*time.Millisecond, 0)
	registry := device.NewRegistry()
	if err := registry.Register(device.NewSimulatorDriver(simAdapter)); err != nil {
		t.Fatalf("注册模拟器驱动失败: %v", err)
	}
	if err := registry.Register(homekit.NewDriver(client)); err != nil {
		t.Fatalf("注册 homekit-lan 驱动失败: %v", err)
	}
	multi := device.NewMultiAdapter(registry)
	t.Cleanup(func() {
		_ = multi.Close()
		_ = registry.Close()
	})
	return newTestServerWith(t, multi, time.Second)
}

func homekitItemBody(name string, x, y int, binding map[string]any) string {
	raw, _ := json.Marshal(map[string]any{
		"typeKey": "homekit_desk_lamp",
		"name":    name,
		"x":       x,
		"y":       y,
		"attrs":   map[string]any{"binding": binding},
	})
	return string(raw)
}

func TestHomekitLampPairProbeAndControl(t *testing.T) {
	session := &fakeHomekitSession{values: map[uint64]any{}}
	client := &fakeHomekitClient{
		accessories: []homekit.Accessory{{ID: "AA", Name: "Lamp", IP: "192.168.4.2", Port: 80, Paired: true}},
		session:     session,
	}
	h := newHomekitServer(t, client)
	admin := loginAs(t, h, "zhang")
	item := createItem(t, h, admin, homekitItemBody("HomeKit 台灯", 60, 60, map[string]any{
		"accessoryId": "AA", "ip": "192.168.4.2",
	}))
	t.Cleanup(func() { do(t, h, http.MethodDelete, "/api/items/"+item.ID, "", admin) })

	// 探测：不写状态/历史/命令日志。
	pool := openProbePool(t)
	before := probeSideEffects(t, pool)
	w, result := probeItem(t, h, admin, item.ID, `{}`)
	if w.Code != http.StatusOK || !result.OK {
		t.Fatalf("已配对 HomeKit 配件探测应成功，实际 %d：%s", w.Code, w.Body.String())
	}
	if after := probeSideEffects(t, pool); before != after {
		t.Fatalf("探测不应写状态/历史/命令日志：before=%+v after=%+v", before, after)
	}

	// 控制 + 回读：色温按 mireds 换算回 Kelvin。
	for _, command := range []struct {
		key  string
		raw  string
		want any
	}{
		{"on", "true", true},
		{"brightness", "60", float64(60)},
		{"color_temp", "4000", float64(4000)},
	} {
		requestID, response := sendMijiaCommand(t, h, admin, item.ID, command.key, command.raw)
		if response.Code != http.StatusAccepted {
			t.Fatalf("%s 命令应 202，实际 %d：%s", command.key, response.Code, response.Body.String())
		}
		if row := commandLogOf(t, requestID); row.Status != "ok" || row.Source != "manual" {
			t.Fatalf("%s 命令日志应为 ok/manual，实际 %+v", command.key, row)
		}
		state := stateForKey(t, itemStates(t, h, admin, item.ID), command.key)
		if state.Source != "device" || state.Value != command.want {
			t.Fatalf("%s 状态应为 device/%#v，实际 %+v", command.key, command.want, state)
		}
	}

	// 配对入口：设置码不回显，也不进入 item.attrs。
	pairBody := `{"binding":{"accessoryId":"AA","ip":"192.168.4.2"},"setupCode":"11122333"}`
	pair := do(t, h, http.MethodPost, "/api/items/"+item.ID+"/homekit/pair", pairBody, admin)
	if pair.Code != http.StatusOK || strings.Contains(pair.Body.String(), "11122333") {
		t.Fatalf("配对应成功且不回显设置码，实际 %d：%s", pair.Code, pair.Body.String())
	}
	var pairResult struct {
		OK bool `json:"ok"`
	}
	_ = json.Unmarshal(pair.Body.Bytes(), &pairResult)
	if !pairResult.OK {
		t.Fatalf("配对结果应 ok，实际 %s", pair.Body.String())
	}
	items := listItems(t, h, admin, "?q=HomeKit")
	for _, row := range items {
		if row.ID != item.ID {
			continue
		}
		if strings.Contains(fmt.Sprint(row.Attrs), "11122333") || strings.Contains(fmt.Sprint(row.Attrs), "setupCode") {
			t.Fatalf("设置码不应进入 item.attrs：%+v", row.Attrs)
		}
	}
}

func TestHomekitLampUnpairedAndPermissions(t *testing.T) {
	client := &fakeHomekitClient{
		accessories: []homekit.Accessory{{ID: "BB", Name: "Lamp", IP: "192.168.4.3", Port: 80}},
		session:     &fakeHomekitSession{values: map[uint64]any{}},
	}
	h := newHomekitServer(t, client)
	admin := loginAs(t, h, "zhang")
	member := loginAs(t, h, "li")
	item := createItem(t, h, admin, homekitItemBody("未配对 HomeKit 灯", 80, 80, map[string]any{
		"accessoryId": "BB", "ip": "192.168.4.3",
	}))
	t.Cleanup(func() { do(t, h, http.MethodDelete, "/api/items/"+item.ID, "", admin) })

	if _, w := sendMijiaCommand(t, h, admin, item.ID, "on", "true"); w.Code != http.StatusBadRequest || errorCode(t, w) != "VALIDATION_FAILED" {
		t.Fatalf("未配对设备应 400 VALIDATION_FAILED，实际 %d：%s", w.Code, w.Body.String())
	}
	if w := do(t, h, http.MethodPost, "/api/items/"+item.ID+"/homekit/pair",
		`{"binding":{"accessoryId":"BB","ip":"192.168.4.3"},"setupCode":"11122333"}`, member); w.Code != http.StatusForbidden {
		t.Fatalf("member 不应能配对，实际 %d", w.Code)
	}
	if w := do(t, h, http.MethodPost, "/api/items/"+item.ID+"/homekit/pair",
		`{"binding":{"accessoryId":"BB"},"setupCode":""}`, admin); w.Code != http.StatusBadRequest {
		t.Fatalf("空设置码应 400，实际 %d", w.Code)
	}
}
