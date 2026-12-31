package api

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device/mijialan"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

func TestMijiaPlacementNoDBRequest(t *testing.T) {
	home := store.DefaultHouseholdID
	admin := Account{ID: uuid.New(), HouseholdID: &home, Role: "admin"}
	s := &Server{mijiaQR: mijialan.NewQRSessionManager(nil)}
	check := func(a Account, body string, want int) {
		t.Helper()
		ctx := context.WithValue(context.Background(), accountKey{}, a)
		req := httptest.NewRequest(http.MethodPost, "/api/mijia/placements", strings.NewReader(body)).WithContext(ctx)
		w := httptest.NewRecorder()
		s.CreateMijiaPlacement(w, req)
		if w.Code != want {
			t.Errorf("status=%d, want %d for %s: %s", w.Code, want, body, w.Body)
		}
	}
	const required = `{"sessionId":"test","deviceId":"dev","name":"温度计"`
	const valid = required + `,"x":0,"y":0}`
	check(admin, valid, 404)
	check(Account{Role: "member", HouseholdID: &home}, valid, 403)
	another := uuid.New()
	check(Account{Role: "admin", HouseholdID: &another}, valid, 403)
	for _, body := range []string{
		required + `,"x":10}`, required + `,"y":10}`, required + `,"x":-1,"y":0}`,
		required + `,"x":1,"y":1,"rotation":361}`, valid + `{}`,
		required + `,"x":1,"y":1,"model":"yeelink.light.lamp4"}`,
		required + `,"x":1,"y":1,"typeKey":"sensor_lux"}`,
		required + `,"x":1,"y":1,"token":"forged"}`,
		required + `,"x":1,"y":1,"deviceId":"other"}`,
		required + `,"x":1,"y":1,"DEVICEID":"other"}`,
		required + `,"x":1,"y":1,"rotation":null}`,
		required + `,"x":1,"y":1,"attrs":{"binding":{}}}`,
	} {
		check(admin, body, 400)
	}
}

func TestMijiaPlacementNoDBIdentity(t *testing.T) {
	d := mijialan.CloudDevice{DeviceID: "sensor-1", Model: "miaomiaoce.sensor_ht.t2", Name: "米家台灯", IP: "192.168.0.5", Token: strings.Repeat("a", 32)}
	home := uuid.New()
	in := mijiaPlacementInput{DeviceID: d.DeviceID}
	b, err := in.binding(home, d)
	if err != nil || len(b) != 4 || b["mode"] != "identity" || b["householdId"] != home.String() || b["deviceId"] != d.DeviceID || b["model"] != d.Model {
		t.Fatalf("identity binding: %v, %v", b, err)
	}
	in.IP = "192.168.0.8"
	if _, err = in.binding(home, d); err == nil {
		t.Error("accepted an IP for a read-only sensor")
	}
	d.Model = "roborock.vacuum.a10"
	in.IP = ""
	if _, err = in.binding(home, d); err == nil {
		t.Error("accepted unsupported model")
	}
	d.Model = "yeelink.light.lamp4"
	for _, in.IP = range []string{"127.0.0.1", "8.8.8.8", "::1", "169.254.1.1", "not-an-ip"} {
		if _, err = in.binding(home, d); err == nil {
			t.Errorf("accepted %q", in.IP)
		}
	}
	in.IP = "192.168.0.8"
	b, err = in.binding(home, d)
	if err != nil || len(b) != 4 || b["ip"] != in.IP || b["mode"] != "" {
		t.Errorf("lamp binding: %v, %v", b, err)
	}
	d.Token = "invalid"
	if _, err = in.binding(home, d); err == nil {
		t.Error("accepted invalid authorization")
	}
}

func TestMijiaPlacementNoDBLanding(t *testing.T) {
	p := roomForTest(400, 300)
	w := p.layout.lines[1]
	off, x, y := 110.0, 42.0, 72.0
	in := mijiaPlacementInput{Name: "人体传感器", X: &x, Y: &y, WallID: &w.ID, WallOffset: &off}
	wall := ItemType{Key: "mijia_sensor_pir", Mount: "wall", DefaultWidth: 8, DefaultDepth: 8}
	pos, err := in.landing(p, wall)
	if err != nil || pos.X != 400 || pos.Y != 110 || pos.Rotation != 90 || pos.WallID == nil || *pos.WallID != w.ID {
		t.Fatalf("wall position: %+v, %v", pos, err)
	}
	off = 299
	if _, err = in.landing(p, wall); err == nil {
		t.Error("clamped an impossible position")
	}
	off = 10
	foreign := uuid.New()
	in.WallID = &foreign
	if _, err = in.landing(p, wall); err == nil {
		t.Error("accepted unknown wall")
	}
	floor := ItemType{Key: "mijia_sensor_th", Mount: "floor", DefaultWidth: 8, DefaultDepth: 8}
	if _, err = in.landing(p, floor); err == nil {
		t.Error("accepted wall binding for a floor device")
	}
	in.WallID, in.WallOffset = nil, nil
	if _, err = in.landing(p, wall); err == nil {
		t.Error("accepted hanging device without a wall")
	}
	pos, err = in.landing(p, floor)
	if err != nil || pos.RoomHash == nil || *pos.RoomHash != "study" {
		t.Fatalf("floor position: %+v, %v", pos, err)
	}
	x = 6
	if _, err = in.landing(p, floor); err == nil {
		t.Error("allowed sensor to intersect the wall")
	}
}
