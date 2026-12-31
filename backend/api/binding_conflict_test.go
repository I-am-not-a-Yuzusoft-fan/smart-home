package api_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control/controltest"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device/mijialan"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
	storegen "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store/gen"
)

type bindingTokens struct{ writes int }

func (*bindingTokens) Token(string) (string, bool)     { return "", false }
func (s *bindingTokens) SetToken(string, string) error { s.writes++; return nil }

// The two homes are authorized by the same fake manufacturer account. The
// second QR flow must stop before writing credentials or contacting the driver.
func TestMijiaDuplicateQRReturnsConflictBeforeWritingToken(t *testing.T) {
	pool := controltest.Open(t)
	ctx := context.Background()
	other := uuid.New()
	if _, err := pool.Exec(ctx, "INSERT INTO household(id,name,invite_token) VALUES($1,'另一个家庭',$2)", other, uuid.NewString()); err != nil {
		t.Fatal(err)
	}
	const did = "1239045642"
	const private = "00112233445566778899aabbccddeeff"
	if _, err := pool.Exec(ctx, `INSERT INTO item(household_id,name,type_key,attrs) VALUES($1,'另一个家庭的设备','mijia_desk_lamp',
 '{"binding":{"deviceId":"1239045642","ip":"192.0.2.6","model":"mjtd01yl"}}')`, other); err != nil {
		t.Fatal(err)
	}
	handler := control.NewCommandHandler(pool, device.NewSimulatorAdapter(0, 0), time.Second)
	srv := api.New(api.NewPGAccounts(storegen.New(pool)), api.NewPGPlan(pool), api.NewPGItemTypes(pool), store.NewItems(pool), handler,
		api.NewSessionCodec("test-session-qr-duplicate", time.Hour), false, "test", slog.New(slog.NewTextHandler(io.Discard, nil)))
	mgr := mijialan.NewQRSessionManager(&apiFakeMijiaCloud{devices: []mijialan.CloudDevice{
		{DeviceID: did, Name: "台灯", Model: "mjtd01yl", IP: "192.0.2.8", Online: true, Token: private},
	}})
	tokens := &bindingTokens{}
	srv.SetMijiaQR(mgr, tokens)
	h := srv.Router()
	admin := loginAs(t, h, "zhang")
	lamp := createItem(t, h, admin, `{"typeKey":"mijia_desk_lamp","name":"台灯","x":100,"y":100}`)
	var actor string
	if err := pool.QueryRow(ctx, "SELECT id::text FROM app_user WHERE username='zhang'").Scan(&actor); err != nil {
		t.Fatal(err)
	}
	session, err := mgr.CreateSession(ctx, actor, "cn")
	if err != nil {
		t.Fatal(err)
	}
	for end := time.Now().Add(3 * time.Second); ; {
		if _, err = mgr.PeekDevice(session.SessionID, actor, did); err == nil {
			break
		}
		if time.Now().After(end) {
			t.Fatal("fake QR session did not become ready")
		}
		time.Sleep(time.Millisecond * 10)
	}
	body, _ := json.Marshal(map[string]string{"sessionId": session.SessionID, "deviceId": did})
	path := "/api/items/" + lamp.ID + "/mijia/bind"
	result := do(t, h, http.MethodPost, path, string(body), admin)
	if result.Code != http.StatusConflict || errorCode(t, result) != "CONFLICT" || tokens.writes != 0 {
		t.Fatalf("bind status=%d token writes=%d", result.Code, tokens.writes)
	}
	for _, hidden := range []string{other.String(), private, did, "另一个家庭", "192.0.2.6", "physical_target_owner"} {
		if strings.Contains(result.Body.String(), hidden) {
			t.Fatal("conflict exposed private binding information")
		}
	}
	var unbound bool
	if err := pool.QueryRow(ctx, "SELECT NOT(attrs ? 'binding') FROM item WHERE id=$1", lamp.ID).Scan(&unbound); err != nil || !unbound {
		t.Fatal("rejected binding altered the target")
	}
	// Releasing the old owner explicitly allows an intentional transfer. The
	// duplicate attempt did not consume the QR session or leave a partial write.
	if _, err = pool.Exec(ctx, "UPDATE item SET attrs='{}' WHERE household_id=$1", other); err != nil {
		t.Fatal(err)
	}
	result = do(t, h, http.MethodPost, path, string(body), admin)
	if result.Code != http.StatusOK || tokens.writes != 1 {
		t.Fatalf("binding after release: status=%d token writes=%d", result.Code, tokens.writes)
	}
	// A stale layout undo embeds the deleted item's old metadata. It cannot
	// reacquire the target after a different home has taken ownership.
	page := uuid.NewString()
	call := planCaller(t, h, admin, &page)
	call("GET", "/api/plan", "", 200)
	call("DELETE", "/api/items/"+lamp.ID, "", 204)
	if _, err = pool.Exec(ctx, `UPDATE item SET attrs='{"binding":{"deviceId":"1239045642","model":"mjtd01yl","ip":"192.0.2.9"}}'
      WHERE household_id=$1`, other); err != nil {
		t.Fatal(err)
	}
	undo := call("POST", "/api/plan/history", `{"action":"undo"}`, 409)
	if !strings.Contains(undo.Body.String(), "已有绑定") {
		t.Fatal("undo conflict did not tell the operator how to resolve the binding")
	}
	var restored bool
	if err := pool.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM item WHERE id=$1)", lamp.ID).Scan(&restored); err != nil || restored {
		t.Fatal("failed undo left a partially restored item")
	}
}
