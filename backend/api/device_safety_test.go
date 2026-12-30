package api_test

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control/controltest"
)

func TestItemSafetyAndOptimisticCommands(t *testing.T) {
	controltest.Scope(t)
	h := newTestServer(t)
	member, admin := loginAs(t, h, "li"), loginAs(t, h, "zhang")
	const item = "/api/items/00000000-0000-4000-8000-000000000301"
	const path = item + "/safety"
	const pir = "/api/items/00000000-0000-4000-8000-000000000306/safety"
	const hold = `{"capabilityKey":"on","minutes":10}`
	const release = `{"capabilityKey":"on","minutes":0}`
	for _, body := range []string{`{"capabilityKey":"on"}`, `{"capabilityKey":"on","minutes":721}`, `{"capabilityKey":"on","minutes":10,"admin":true}`, hold + `{}`} {
		if w := do(t, h, http.MethodPut, path, body, admin); w.Code != 400 {
			t.Fatalf("bad safety payload got %d", w.Code)
		}
	}
	if w := do(t, h, http.MethodPut, path, hold, admin); w.Code != 200 {
		t.Fatalf("hold %d %s", w.Code, w.Body.String())
	}
	w := do(t, h, http.MethodGet, path, "", member)
	var status control.SafetyStatus
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &status) != nil || len(status.Holds) != 1 || status.Holds[0].Mine {
		t.Fatalf("safety view %d %s", w.Code, w.Body.String())
	}
	if w := do(t, h, http.MethodPut, path, release, member); w.Code != 403 {
		t.Fatalf("foreign hold release %d", w.Code)
	}
	if w := do(t, h, http.MethodPut, path, release, admin); w.Code != 200 {
		t.Fatalf("release own %d", w.Code)
	}
	const change = `{"capabilityKey":"occupied","minutes":5,"simulatedOccupied":false}`
	if w := do(t, h, http.MethodPut, pir, change, member); w.Code != 403 {
		t.Fatalf("member PIR update %d", w.Code)
	}
	if w := do(t, h, http.MethodPut, pir, change, admin); w.Code != 200 {
		t.Fatalf("admin PIR update %d %s", w.Code, w.Body.String())
	}
	if w := do(t, h, http.MethodPut, pir, `{"capabilityKey":"occupied","minutes":0,"simulatedOccupied":false}`, admin); w.Code != 200 {
		t.Fatalf("reset PIR %d", w.Code)
	}
	w = do(t, h, http.MethodGet, item+"/states", "", admin)
	var states []struct {
		CapabilityKey string    `json:"capabilityKey"`
		UpdatedAt     time.Time `json:"updatedAt"`
	}
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &states) != nil {
		t.Fatalf("states %d", w.Code)
	}
	var old time.Time
	for _, s := range states {
		if s.CapabilityKey == "on" {
			old = s.UpdatedAt
		}
	}
	if old.IsZero() {
		t.Fatal("missing on timestamp")
	}
	request := func() string {
		return `{"requestId":"` + uuid.NewString() + `","capabilityKey":"on","value":false,"expectedUpdatedAt":"` + old.Format(time.RFC3339Nano) + `"}`
	}
	first := request()
	for _, body := range []string{first, first} {
		if w := do(t, h, http.MethodPost, item+"/commands", body, admin); w.Code != 202 {
			t.Fatalf("state-aware request %d %s", w.Code, w.Body.String())
		}
	}
	if w := do(t, h, http.MethodPost, item+"/commands", request(), admin); w.Code != 409 {
		t.Fatalf("stale action %d %s", w.Code, w.Body.String())
	}
}
