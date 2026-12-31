package api_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device/mijialan"
	itemstore "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

type apiFakeMijiaCloud struct {
	devices []mijialan.CloudDevice
}

func (f *apiFakeMijiaCloud) StartQRLogin(_ context.Context) (mijialan.QRLoginInit, error) {
	return mijialan.QRLoginInit{
		QRImageDataURL: "data:image/png;base64,iVBORw0KGgo=",
		LoginPollURL:   "https://example.invalid/lp",
		ExpiresAt:      time.Now().Add(2 * time.Minute),
	}, nil
}

func (f *apiFakeMijiaCloud) WaitQRAndFetchDevices(_ context.Context, _, _ string) ([]mijialan.CloudDevice, error) {
	return f.devices, nil
}

func TestMijiaQRLoginBindTokenIsolationAndProbe(t *testing.T) {
	const (
		existingID    = "existing-device"
		existingToken = "11111111111111111111111111111111"
		lampID        = "123950296"
		lampToken     = "00112233445566778899aabbccddeeff"
		sensorID      = "blt.3.test-sensor"
		vacuumID      = "999999999"
		vacuumToken   = "ffeeddccbbaa99887766554433221100"
	)

	pool := testPool(t)
	credPath := filepath.Join(t.TempDir(), "mijia-credentials.json")
	tokenStore := mijialan.NewFileTokenStore(credPath)
	if err := tokenStore.SetToken(existingID, existingToken); err != nil {
		t.Fatalf("seed existing token failed: %v", err)
	}

	transport := mijialan.NewTestTransport()
	transport.SetTokenStore(tokenStore)
	transport.SetValidToken(lampToken)

	registry := device.NewRegistry()
	if err := registry.Register(device.NewSimulatorDriver(device.NewSimulatorAdapter(5*time.Millisecond, 0))); err != nil {
		t.Fatalf("register sim: %v", err)
	}
	if err := registry.Register(mijialan.NewDriverWithTransport(func(device.Binding) mijialan.Transport {
		return transport
	})); err != nil {
		t.Fatalf("register mijia-lan: %v", err)
	}
	multi := device.NewMultiAdapter(registry)
	t.Cleanup(func() {
		_ = multi.Close()
		_ = registry.Close()
	})

	cmdHandler := control.NewCommandHandler(pool, multi, time.Second)
	codec := api.NewSessionCodec("test-secret-for-mijia-qr-sessions", time.Hour)
	srv := api.New(
		api.NewPGAccountsWithPool(pool),
		api.NewPGPlan(pool),
		api.NewPGItemTypes(pool),
		itemstore.NewItems(pool),
		cmdHandler,
		codec,
		false,
		"test",
		slog.New(slog.NewTextHandler(io.Discard, nil)),
	)
	qrMgr := mijialan.NewQRSessionManager(&apiFakeMijiaCloud{
		devices: []mijialan.CloudDevice{
			{DeviceID: lampID, Name: "米家台灯 1S", Model: "mjtd01yl", IP: "192.168.4.2", Token: lampToken, Online: true},
			{DeviceID: vacuumID, Name: "米家台灯", Model: "roborock.vacuum.a10", IP: "192.168.4.9", Token: vacuumToken, Online: true},
			{DeviceID: sensorID, Name: "米家台灯 1S", Model: "lumi.motion.bmgl01", Online: true},
			{DeviceID: "missing-auth", Name: "台灯", Model: "yeelink.light.lamp4", IP: "192.168.4.2", Token: "invalid"},
		},
	})
	srv.SetMijiaQR(qrMgr, tokenStore)
	h := srv.Router()

	admin := loginAs(t, h, "zhang")
	member := loginAs(t, h, "li")

	// 创建一个未绑定的米家台灯物品
	createRes := do(t, h, http.MethodPost, "/api/items", `{"typeKey":"mijia_desk_lamp","name":"书桌米家灯","x":120,"y":120}`, admin)
	if createRes.Code != http.StatusCreated {
		t.Fatalf("create mijia lamp: status=%d body=%s", createRes.Code, createRes.Body.String())
	}
	var created struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(createRes.Body.Bytes(), &created); err != nil {
		t.Fatalf("decode created item: %v", err)
	}
	t.Cleanup(func() {
		_ = do(t, h, http.MethodDelete, "/api/items/"+created.ID, "", admin)
	})

	// 1. 非管理员无权发起扫码
	if w := do(t, h, http.MethodPost, "/api/mijia/qr-sessions", `{"region":"cn"}`, member); w.Code != http.StatusForbidden {
		t.Fatalf("member create qr session: want 403, got %d", w.Code)
	}

	// 2. 管理员发起扫码会话
	startW := do(t, h, http.MethodPost, "/api/mijia/qr-sessions", `{"region":"cn"}`, admin)
	if startW.Code != http.StatusOK {
		t.Fatalf("create qr session: status=%d body=%s", startW.Code, startW.Body.String())
	}
	var started mijialan.QRSessionSnapshot
	if err := json.Unmarshal(startW.Body.Bytes(), &started); err != nil {
		t.Fatalf("decode start snapshot: %v", err)
	}
	if started.SessionID == "" || !strings.HasPrefix(started.QRImageDataURL, "data:image/png;base64,") {
		t.Fatalf("unexpected start snapshot: %+v", started)
	}

	// 3. 非管理员无权轮询
	if w := do(t, h, http.MethodGet, "/api/mijia/qr-sessions/"+started.SessionID, "", member); w.Code != http.StatusForbidden {
		t.Fatalf("member poll qr session: want 403, got %d", w.Code)
	}
	if w := do(t, h, http.MethodDelete, "/api/mijia/qr-sessions/"+started.SessionID, "", member); w.Code != http.StatusForbidden {
		t.Fatalf("member cancel qr session: want 403, got %d", w.Code)
	}

	// 4. 管理员轮询直到 ready，且响应体绝不包含任何 token
	var ready mijialan.QRSessionSnapshot
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		pollW := do(t, h, http.MethodGet, "/api/mijia/qr-sessions/"+started.SessionID, "", admin)
		if pollW.Code != http.StatusOK {
			t.Fatalf("poll qr session: status=%d body=%s", pollW.Code, pollW.Body.String())
		}
		if strings.Contains(pollW.Body.String(), lampToken) || strings.Contains(pollW.Body.String(), vacuumToken) {
			t.Fatalf("poll response leaked token: %s", pollW.Body.String())
		}
		_ = json.Unmarshal(pollW.Body.Bytes(), &ready)
		if ready.Status == mijialan.QRStatusReady {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if ready.Status != mijialan.QRStatusReady || len(ready.Devices) != 4 {
		t.Fatalf("expected ready with 4 devices, got %+v", ready)
	}

	var sensor, lamp mijialan.DeviceProfile
	for _, d := range ready.Devices {
		switch d.DeviceID {
		case sensorID:
			sensor = d.Profile
		case lampID:
			lamp = d.Profile
		}
	}
	if !sensor.Bindable || sensor.BindingMode != "identity" || sensor.TypeKey != "sensor_pir" || !lamp.Bindable || lamp.BindingMode != "control" || lamp.TypeKey != "mijia_desk_lamp" {
		t.Fatalf("unexpected scanner profiles %+v %+v", sensor, lamp)
	}
	// Failed attempts must leave the same owner's session available for retry.
	for _, body := range []map[string]any{
		{"deviceId": vacuumID},
		{"deviceId": sensorID, "ip": "192.168.4.8"},
		{"deviceId": sensorID, "profile": map[string]any{"bindingMode": "control", "bindable": true}},
		{"deviceId": "missing-auth"},
		{"deviceId": lampID, "ip": "not-an-ip"},
		{"deviceId": lampID, "ip": "192.0.2.1"},
	} {
		body["sessionId"] = started.SessionID
		b, _ := json.Marshal(body)
		w := do(t, h, http.MethodPost, "/api/items/"+created.ID+"/mijia/bind", string(b), admin)
		if w.Code != http.StatusBadRequest || strings.Contains(w.Body.String(), vacuumToken) || strings.Contains(w.Body.String(), lampToken) {
			t.Fatalf("invalid binding status %d", w.Code)
		}
	}
	var untouched bool
	if err := pool.QueryRow(context.Background(), "SELECT NOT (attrs ? 'binding') FROM item WHERE id=$1", created.ID).Scan(&untouched); err != nil || !untouched {
		t.Fatalf("rejected binding modified the item: %v", err)
	}
	if data, err := os.ReadFile(credPath); err != nil || strings.Contains(string(data), lampToken) || strings.Contains(string(data), vacuumToken) || strings.Contains(string(data), sensorID) {
		t.Fatal("rejected binding modified the credential file")
	}

	// 5. 确认绑定选中台灯
	bindBody, _ := json.Marshal(map[string]any{
		"sessionId": started.SessionID,
		"deviceId":  lampID,
	})
	bindW := do(t, h, http.MethodPost, "/api/items/"+created.ID+"/mijia/bind", string(bindBody), admin)
	if bindW.Code != http.StatusOK {
		t.Fatalf("bind mijia item: status=%d body=%s", bindW.Code, bindW.Body.String())
	}
	if strings.Contains(bindW.Body.String(), lampToken) || strings.Contains(bindW.Body.String(), vacuumToken) {
		t.Fatalf("bind response leaked token: %s", bindW.Body.String())
	}
	var bindResp struct {
		Binding map[string]string `json:"binding"`
		Probe   struct {
			OK      bool   `json:"ok"`
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"probe"`
	}
	if err := json.Unmarshal(bindW.Body.Bytes(), &bindResp); err != nil {
		t.Fatalf("decode bind response: %v", err)
	}
	if !bindResp.Probe.OK {
		t.Fatalf("expected auto probe OK after bind, got %+v", bindResp)
	}
	if bindResp.Binding["deviceId"] != lampID || bindResp.Binding["ip"] != "192.168.4.2" {
		t.Fatalf("unexpected saved binding: %+v", bindResp.Binding)
	}

	// 6. 验证凭据文件：仅合并写入选中台灯的 token，保留既有条目，绝不写入未选中的扫地机 token
	rawCred, err := os.ReadFile(credPath)
	if err != nil {
		t.Fatalf("read cred file: %v", err)
	}
	if !strings.Contains(string(rawCred), existingToken) || !strings.Contains(string(rawCred), lampToken) {
		t.Fatalf("expected existing + selected lamp token in cred file")
	}
	if strings.Contains(string(rawCred), vacuumToken) {
		t.Fatalf("unselected device token must NOT be written to cred file")
	}

	// 7. 验证绑定后内存会话立即销毁
	if w := do(t, h, http.MethodGet, "/api/mijia/qr-sessions/"+started.SessionID, "", admin); w.Code != http.StatusNotFound {
		t.Fatalf("expected 404 after session consumed, got %d", w.Code)
	}

	// 8. 验证数据库中 item.attrs.binding 不包含 token
	getItemW := do(t, h, http.MethodGet, "/api/items", "", admin)
	if strings.Contains(getItemW.Body.String(), lampToken) {
		t.Fatalf("GET /api/items leaked token")
	}
}
