package api_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"
)

func TestPanelLockDeidentifiesAndRevokes(t *testing.T) {
	h, p := multiServer(t)
	b, _ := multiServer(t)
	admin := newAccount(t, h, p, "admin")
	foreign := newAccount(t, b, p, "admin")
	lamp := placeForTest(t, p, admin, "living")
	other := placeForTest(t, p, foreign, "private")
	unused := placeForTest(t, p, admin, "bedroom")
	setup := func(sql string, args ...any) {
		t.Helper()
		if _, err := p.Exec(t.Context(), sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	setup(`INSERT INTO room_name(household_id,polygon_hash,name,kind) VALUES($1,'living','客厅','living')`, admin.HouseholdID)
	setup(`INSERT INTO capability_state(item_id,capability_key,value,source,updated_at) VALUES($1,'on','false','device',now())`, lamp)
	lock := func(id string, pair, control bool, code int) *http.Cookie {
		t.Helper()
		w := do(t, h, "POST", "/api/household/panels", fmt.Sprintf(`{"items":[%q],"minutes":30,"pair":%t,"control":%t}`, id, pair, control), admin.session)
		if w.Code != code {
			t.Fatalf("panel status %d wanted %d", w.Code, code)
		}
		if code != 201 {
			return nil
		}
		if !pair {
			return sessionCookie(t, w)
		}
		var token struct{ Code string }
		if json.Unmarshal(w.Body.Bytes(), &token) != nil || token.Code == "" {
			t.Fatal("no one-time code")
		}
		redeem := func(code int) *http.Cookie {
			t.Helper()
			rec := do(t, b, "POST", "/api/auth/panel", fmt.Sprintf(`{"code":%q}`, token.Code), nil)
			if rec.Code != code {
				t.Fatalf("pairing %d wanted %d", rec.Code, code)
			}
			if code == 201 {
				return sessionCookie(t, rec)
			}
			return nil
		}
		result := redeem(201)
		redeem(400)
		return result
	}
	lock(lamp, false, true, 400) // binding not allowed
	lock(other, false, true, 400)
	setup(`UPDATE item SET attrs='{}' WHERE id=$1`, lamp)
	guest := lock(lamp, true, false, 201)
	type panelSnapshot struct {
		Lamps []struct {
			Slot     int
			Revision string
			On       *bool
			Control  bool
		}
	}
	inspect := func(cookie *http.Cookie) panelSnapshot {
		t.Helper()
		w := do(t, b, "GET", "/api/panel", "", cookie)
		var data panelSnapshot
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &data) != nil || len(data.Lamps) != 1 || data.Lamps[0].On == nil || data.Lamps[0].Revision == "" {
			t.Fatalf("bad panel state %d", w.Code)
		}
		for _, path := range []string{"/api/auth/me", "/api/panel"} {
			raw := do(t, b, "GET", path, "", cookie).Body.String()
			for _, word := range []string{admin.HouseholdID, admin.Username, lamp, unused, "回归样灯", "客厅", "bedroom", "living", "updatedAt"} {
				if strings.Contains(raw, word) {
					t.Errorf("panel leaked private field %s", word)
				}
			}
		}
		return data
	}
	for _, path := range []string{"/api/items", "/api/item-types", "/api/plan", "/api/household/members", "/api/butler/model", "/api/modes", "/api/command-logs", "/api/agent", "/ws/state"} {
		if code := do(t, h, "GET", path, "", guest).Code; code != 403 {
			t.Errorf("%s %d", path, code)
		}
	}
	for _, path := range []string{"/api/butler/parse", "/api/household/leave", "/api/household/panels", "/api/items/" + lamp + "/commands"} {
		if code := do(t, h, "POST", path, "{}", guest).Code; code != 403 {
			t.Errorf("%s %d", path, code)
		}
	}
	toggle := func(cookie *http.Cookie, data panelSnapshot, code int) {
		t.Helper()
		v := data.Lamps[0]
		w := do(t, h, "POST", "/api/panel", fmt.Sprintf(`{"slot":%d,"revision":%q,"on":true,"requestId":%q}`, v.Slot, v.Revision, uuid.NewString()), cookie)
		if w.Code != code {
			t.Fatalf("panel toggle got %d want %d", w.Code, code)
		}
	}
	view := inspect(guest)
	if view.Lamps[0].Control {
		t.Fatal("read-only panel can write")
	}
	toggle(guest, view, 403)
	var g identity
	_ = json.Unmarshal(do(t, b, "GET", "/api/auth/me", "", guest).Body.Bytes(), &g)
	if do(t, b, "PUT", "/api/household/members/"+g.ID+"/policy", `{"restricted":false,"grants":[]}`, admin.session).Code != 409 {
		t.Error("panel may be upgraded")
	}
	if do(t, b, "DELETE", "/api/household/members/"+g.ID, "", admin.session).Code != 204 || do(t, h, "GET", "/api/panel", "", guest).Code != 401 {
		t.Error("single-screen revocation failed")
	}
	child := lock(lamp, false, true, 201)
	if do(t, b, "GET", "/api/items", "", admin.session).Code != 401 {
		t.Error("old admin cookie survived lock")
	}
	editable := inspect(child)
	if !editable.Lamps[0].Control {
		t.Fatal("missing lamp control")
	}
	toggle(child, editable, 202)
	toggle(child, editable, 409)
	if !*inspect(child).Lamps[0].On {
		t.Error("panel did not converge")
	}
	setup(`UPDATE item SET room_hash='study' WHERE id=$1`, lamp)
	if w := do(t, b, "GET", "/api/panel", "", child); w.Code != 200 || !strings.Contains(w.Body.String(), `"lamps":[]`) {
		t.Errorf("moved lamp still visible (%d)", w.Code)
	}
	setup(`UPDATE login_session SET expires_at=now()-interval '1 second' WHERE user_id IN (SELECT id FROM app_user WHERE household_id=$1 AND role='member')`, admin.HouseholdID)
	if do(t, b, "GET", "/api/panel", "", child).Code != 401 {
		t.Error("expired child cookie still usable")
	}
	setup(`DELETE FROM app_user WHERE household_id=$1 AND role='member'`, admin.HouseholdID)
}
