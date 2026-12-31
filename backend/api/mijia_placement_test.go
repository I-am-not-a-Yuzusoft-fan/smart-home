package api_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control/controltest"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device/mijialan"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

const (
	placementPath       = "/api/mijia/placements"
	placementToken      = "0123456789abcdef0123456789abcdef"
	placementCloudToken = "fake-placement-cloud-secret"
)

// Even a sensor with both types of authorization must never persist either.
type placementCloud struct{ apiFakeMijiaCloud }

func (c *placementCloud) WaitQRAndFetchDevicesWithSession(context.Context, string, string) ([]mijialan.CloudDevice, mijialan.CloudSession, error) {
	return c.devices, mijialan.CloudSession{ServiceToken: placementCloudToken, UserID: "test-only", SSecurity: "test-only", Region: "cn"}, nil
}

type placementDevices struct {
	api.CommandHandler
	failLocal, failCloud, failProbe bool
	tokens, sessions, probes        int
	tokenKey, sessionKey            string
	probed                          map[string]any
}

func (*placementDevices) Token(string) (string, bool) { return "", false }
func (*placementDevices) Session(string) (mijialan.CloudSession, bool) {
	return mijialan.CloudSession{}, false
}
func (d *placementDevices) SetToken(key, token string) error {
	d.tokens++
	d.tokenKey = key
	if d.failLocal || token != placementToken {
		return errors.New(placementToken)
	}
	return nil
}
func (d *placementDevices) SetSession(key string, session mijialan.CloudSession) error {
	d.sessions++
	d.sessionKey = key
	if d.failCloud || session.ServiceToken != placementCloudToken {
		return errors.New(placementCloudToken)
	}
	return nil
}
func (d *placementDevices) Probe(_ context.Context, driver string, binding map[string]any) (control.ProbeOutcome, error) {
	d.probes++
	d.probed = binding
	// Exercise the response boundary even when a driver emits sensitive text.
	return control.ProbeOutcome{OK: !d.failProbe && driver == mijialan.DriverName, Code: placementToken, Message: placementCloudToken}, nil
}

type placementFixture struct {
	agentClient
	server *api.Server
	mgr    *mijialan.QRSessionManager
	dev    *placementDevices
	wall   string
}

func newPlacementFixture(t *testing.T) placementFixture {
	t.Helper()
	pool := controltest.Open(t)
	dev := &placementDevices{CommandHandler: control.NewCommandHandler(pool, device.NewSimulatorAdapter(0, 0), time.Second)}
	srv := api.New(api.NewPGAccountsWithPool(pool), api.NewPGPlan(pool), api.NewPGItemTypes(pool), store.NewItems(pool),
		dev, api.NewSessionCodec("fake-mijia-placement-login", time.Hour), false, "test", slog.New(slog.NewTextHandler(io.Discard, nil)))
	mgr := mijialan.NewQRSessionManager(&placementCloud{apiFakeMijiaCloud{devices: []mijialan.CloudDevice{
		{DeviceID: "100", Name: "没有权限改成台灯", Model: "miaomiaoce.sensor_ht.t2", IP: "192.168.1.9", Token: placementToken},
		{DeviceID: "101", Model: "lumi.sen_ill.mgl01"},
		{DeviceID: "102", Model: "lumi.motion.bmgl01"},
		{DeviceID: "103", Model: "lumi.sensor_magnet.v2"},
		{DeviceID: "104", Model: "yeelink.light.lamp4", IP: "192.168.1.5", Token: placementToken},
		{DeviceID: "105", Model: "roborock.vacuum.a10", Name: "米家台灯", Token: placementToken},
		{DeviceID: "106", Model: "yeelink.light.lamp4", IP: "192.168.1.6", Token: placementToken},
		{DeviceID: "107", Model: "miaomiaoce.sensor_ht.t2"},
	}}})
	srv.SetMijiaQR(mgr, dev)
	srv.SetMijiaCloudSessions(dev)
	f := placementFixture{agentClient: agentClient{pool: pool, home: uuid.New(), user: uuid.New(), srv: srv.Router()}, server: srv, mgr: mgr, dev: dev}
	f.fixture(t, "INSERT INTO household(id,name,invite_token) VALUES ($1,'扫码测试家庭',$2)", f.home, uuid.NewString())
	f.login(t, "admin")
	_, walls := rectPlan(t, f.srv, f.cookie, 0, 0, 400)
	f.wall = walls[0]
	return f
}

func (f placementFixture) session(t *testing.T) string {
	t.Helper()
	qr, err := f.mgr.CreateSession(context.Background(), f.user.String(), "cn")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { f.mgr.DeleteSession(qr.SessionID, f.user.String()) })
	for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); {
		if _, err = f.mgr.PeekDevice(qr.SessionID, f.user.String(), "100"); err == nil {
			return qr.SessionID
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("fake scan did not complete")
	return ""
}

func placementBody(session, did string, x, y int, extra string) string {
	return fmt.Sprintf(`{"sessionId":"%s","deviceId":"%s","name":"扫码设备","x":%d,"y":%d%s}`, session, did, x, y, extra)
}

type placementResult struct {
	Item    gen.Item
	Binding map[string]string
	Probe   struct {
		OK            bool
		Message, Code string
	}
}

func checkPlacementResult(t *testing.T, w *httptest.ResponseRecorder, status int) placementResult {
	t.Helper()
	var out placementResult
	if strings.Contains(w.Body.String(), placementToken) || strings.Contains(w.Body.String(), placementCloudToken) {
		t.Fatal("exposed credentials in a placement response")
	}
	if w.Code != status {
		t.Fatalf("status %d, want %d: %s", w.Code, status, w.Body)
	}
	if status == 201 {
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil || out.Item.Id == uuid.Nil || out.Item.Name != "扫码设备" || out.Item.Kind != "device" {
			t.Fatalf("invalid item response: %v %s", err, w.Body)
		}
	}
	return out
}

func (f placementFixture) post(t *testing.T, body string, status int) placementResult {
	t.Helper()
	return checkPlacementResult(t, do(t, f.srv, "POST", placementPath, body, f.cookie), status)
}

func (f placementFixture) assertCount(t *testing.T, expected int) {
	t.Helper()
	var n int
	if err := f.pool.QueryRow(context.Background(), "SELECT count(*) FROM item WHERE household_id=$1 AND attrs ? 'binding'", f.home).Scan(&n); err != nil || n != expected {
		t.Fatalf("stored bindings=%d want %d err=%v", n, expected, err)
	}
}

func TestMijiaPlacementCancel(t *testing.T) {
	f := newPlacementFixture(t)
	q := f.session(t)
	path := "/api/mijia/qr-sessions/" + q
	// Only the initiating account can release or consume the session.
	f.mgr.DeleteSession(q, uuid.NewString())
	if _, err := f.mgr.PeekDevice(q, f.user.String(), "104"); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if w := do(t, f.srv, "DELETE", path, "", f.cookie); w.Code != 204 {
			t.Fatalf("cancel=%d", w.Code)
		}
	}
	if _, err := f.mgr.PeekDevice(q, f.user.String(), "104"); !errors.Is(err, mijialan.ErrQRSessionNotFound) {
		t.Fatal("canceled session retained devices")
	}
	if _, ok := f.mgr.PeekCloudSession(q, f.user.String()); ok {
		t.Fatal("canceled session retained cloud access")
	}
	f.post(t, placementBody(q, "104", 40, 70, ""), 404)
	f.assertCount(t, 0)
}

func TestMijiaPlacementIdentity(t *testing.T) {
	f := newPlacementFixture(t)
	ctx := store.WithHousehold(context.Background(), f.home)
	f.fixture(t, `INSERT INTO opening(wall_id,kind,"offset",width,height,sill) VALUES ($1,'door',240,90,210,0)`, uuid.MustParse(f.wall))
	createItem(t, f.srv, f.cookie, `{"typeKey":"desk","name":"书桌","x":100,"y":175}`)
	q := f.session(t)
	normal := placementBody(q, "100", 100, 175, "")
	member := f.agentClient
	member.user = uuid.New()
	member.login(t, "member")
	checkPlacementResult(t, do(t, f.srv, "POST", placementPath, normal, member.cookie), 403)
	foreign := f.agentClient
	foreign.user = uuid.New()
	foreign.login(t, "admin")
	checkPlacementResult(t, do(t, f.srv, "POST", placementPath, normal, foreign.cookie), 403)
	f.post(t, placementBody(q, "105", 100, 175, ""), 400)
	f.post(t, placementBody(q, "100", 100, 175, `,"typeKey":"mijia_desk_lamp"`), 400)
	f.post(t, placementBody(q, "100", 285, 35, ""), 400) // door clearance
	f.post(t, placementBody(q, "100", 2, 80, ""), 400)   // wall
	f.post(t, placementBody(q, "100", 100, 175, `,"roomHash":"other"`), 400)
	f.assertCount(t, 0)
	var retained bool
	if err := f.pool.QueryRow(ctx, "SELECT EXISTS (SELECT 1 FROM item_type WHERE key=$1)", store.StoredTypeKey(ctx, "mijia_sensor_th")).Scan(&retained); err != nil || retained {
		t.Fatal("failed landing persisted an identity catalogue entry")
	}
	hang := func(offset int) string { return fmt.Sprintf(`,"wallId":"%s","wallOffset":%d`, f.wall, offset) }
	for i, tc := range []struct {
		did, key, mount string
		x, y            int
		extra           string
	}{
		{"100", "mijia_sensor_th", "floor", 100, 175, ""},
		{"101", "mijia_sensor_lux", "floor", 185, 250, ""},
		{"102", "mijia_sensor_pir", "wall", 1, 1, hang(130)},
		{"103", "mijia_door_sensor", "wall", 1, 1, hang(245)},
		{"107", "mijia_sensor_th", "floor", 260, 275, ""},
	} {
		if i != 0 {
			q = f.session(t)
		}
		if tc.did == "102" {
			f.post(t, placementBody(q, tc.did, 1, 1, ""), 400)
			f.post(t, placementBody(q, tc.did, 1, 1, hang(255)), 400)
		}
		if tc.did == "103" {
			f.post(t, placementBody(q, tc.did, 1, 1, hang(131)), 400)
		}
		b := placementBody(q, tc.did, tc.x, tc.y, tc.extra)
		result := f.post(t, b, 201)
		f.post(t, b, 404)
		if result.Probe.OK || !strings.Contains(result.Probe.Message, "已关联身份，未接入实时读数") || result.Item.TypeKey != tc.key ||
			len(result.Binding) != 4 || result.Binding["mode"] != "identity" || result.Binding["deviceId"] != tc.did || result.Binding["householdId"] != f.home.String() {
			t.Fatalf("incorrect public sensor metadata: %+v", result)
		}
		if tc.mount == "wall" && (result.Item.WallId == nil || result.Item.WallId.String() != f.wall || result.Item.Y != 0) {
			t.Fatal("wall was not resolved server-side")
		}
		var ok bool
		err := f.pool.QueryRow(ctx, `SELECT i.type_key=$2 AND t.mijia_identity AND t.kind='device' AND t.icons='sensor' AND t.driver IS NULL
 AND t.mount=$3 AND t.capabilities='[]'::jsonb AND i.attrs=jsonb_build_object('binding',$4::jsonb)
 AND NOT EXISTS (SELECT 1 FROM capability_state WHERE item_id=i.id)
 FROM item i JOIN item_type t ON t.key=i.type_key WHERE i.id=$1 AND i.household_id=$5`,
			result.Item.Id, store.StoredTypeKey(ctx, tc.key), tc.mount, result.Binding, f.home).Scan(&ok)
		if err != nil || !ok {
			t.Fatalf("incorrect sensor persistence for %s: %v", tc.key, err)
		}
	}
	f.assertCount(t, 5)
	// Simulate an older writer that does not know about the reserved keys.
	// The second guard is deferred, so use autocommit to exercise it at commit.
	key := store.StoredTypeKey(ctx, "mijia_sensor_th")
	expectGuard := func(constraint, statement string, args ...any) {
		t.Helper()
		_, err := f.pool.Exec(ctx, statement, args...)
		var pg *pgconn.PgError
		if !errors.As(err, &pg) || pg.Code != "23514" || pg.ConstraintName != constraint {
			t.Fatalf("expected database guard %s, got %v", constraint, err)
		}
	}
	expectGuard("mijia_identity_template", `UPDATE item_type SET driver='simulator' WHERE key=$1`, key)
	expectGuard("mijia_identity_required", `INSERT INTO item(household_id,type_key,name) VALUES ($1,$2,'未关联的副本')`, f.home, key)
	expectGuard("mijia_identity_required", `INSERT INTO item(household_id,type_key,name,attrs) VALUES ($1,$2,'其他家庭的副本',
 '{"binding":{"mode":"identity","deviceId":"sensor-copy","householdId":"other"}}')`, f.home, key)
	if f.dev.tokens+f.dev.sessions+f.dev.probes != 0 {
		t.Fatal("identity-only flow used credentials or hardware")
	}
}

func TestMijiaPlacementLampRollbackRevisionAndProbe(t *testing.T) {
	f := newPlacementFixture(t)
	q := f.session(t)
	page := uuid.NewString()
	revision := revisionOf(t, pageRequest(f.srv, f.cookie, page, "", "GET", "/api/plan", ""), 200)
	body := placementBody(q, "104", 125, 145, `,"ip":"192.168.1.42","rotation":180`)
	submit := func(rev string) *httptest.ResponseRecorder {
		return pageRequest(f.srv, f.cookie, page, rev, "POST", placementPath, body)
	}
	checkPlacementResult(t, submit("stale"), 409)
	f.post(t, placementBody(q, "104", 100, 100, `,"ip":"127.0.0.1"`), 400)
	f.post(t, placementBody(q, "104", 100, 100, `,"wallId":"`+f.wall+`","wallOffset":10`), 400)
	if f.dev.tokens+f.dev.sessions+f.dev.probes != 0 {
		t.Fatal("invalid attempt persisted credentials or contacted hardware")
	}
	f.dev.failLocal = true
	checkPlacementResult(t, submit(revision), 500)
	f.assertCount(t, 0)
	if f.dev.tokens != 1 || f.dev.sessions != 0 || f.dev.probes != 0 {
		t.Fatal("failed local persistence continued to cloud storage or probe")
	}
	f.dev.failLocal = false
	f.dev.failCloud = true
	checkPlacementResult(t, submit(revision), 500)
	f.assertCount(t, 0)
	if f.dev.sessions != 1 || f.dev.probes != 0 {
		t.Fatal("failed cloud persistence continued to probe")
	}
	f.dev.failCloud = false
	w := submit(revision)
	result := checkPlacementResult(t, w, 201)
	if revisionOf(t, w, 201) == revision {
		t.Fatal("success did not advance layout revision")
	}
	expect := mijialan.ScopedCredentialKey(f.home.String(), "104")
	if !result.Probe.OK || result.Item.TypeKey != "mijia_desk_lamp" || result.Item.Rotation != 180 || result.Binding["ip"] != "192.168.1.42" ||
		f.dev.probes != 1 || f.dev.tokenKey != expect || f.dev.sessionKey != expect || f.dev.probed["householdId"] != f.home.String() || len(f.dev.probed) != 4 {
		t.Fatal("incorrect lamp binding, credentials or probe")
	}
	ctx := context.Background()
	var persisted bool
	if err := f.pool.QueryRow(ctx, `SELECT i.attrs=jsonb_build_object('binding',$2::jsonb) AND
 (SELECT count(*) FROM capability_state WHERE item_id=i.id)=3 FROM item i WHERE i.id=$1 AND i.household_id=$3`,
		result.Item.Id, result.Binding, f.home).Scan(&persisted); err != nil || !persisted {
		t.Fatalf("lamp not stored correctly: %v", err)
	}
	f.post(t, body, 404)
	q = f.session(t)
	f.post(t, placementBody(q, "104", 280, 300, ""), 409)
	if f.dev.tokens != 3 || f.dev.sessions != 2 || f.dev.probes != 1 {
		t.Fatal("duplicate lamp wrote credentials or contacted hardware")
	}
	f.dev.failProbe = true
	result = f.post(t, placementBody(q, "106", 280, 300, ""), 201)
	if result.Probe.OK || !strings.Contains(result.Probe.Message, "探测未通过") || f.dev.probes != 2 {
		t.Fatal("probe failure was not reported")
	}
	f.assertCount(t, 2)
}

// Return an error after the second encrypted INSERT to exercise late rollback
// on the same connection as the layout, without disabling a real secret store.
type interruptCredentialWrite struct {
	*store.RuntimeConfigStore
	fail   bool
	writes int
}

func (s *interruptCredentialWrite) PutTx(ctx context.Context, tx pgx.Tx, ns, key string, owner *uuid.UUID, plain []byte) error {
	if err := s.RuntimeConfigStore.PutTx(ctx, tx, ns, key, owner, plain); err != nil {
		return err
	}
	s.writes++
	if s.fail && ns == store.NamespaceMijiaCloudSession {
		return errors.New("simulated persistence interruption")
	}
	return nil
}
func TestMijiaPlacementAtomicSecrets(t *testing.T) {
	f := newPlacementFixture(t)
	ctx := context.Background()
	secrets := &interruptCredentialWrite{RuntimeConfigStore: store.NewRuntimeConfigStore(f.pool, uuid.NewString(), "qa", time.Hour), fail: true}
	f.server.SetRuntimeSecrets(secrets)
	verify := func(did string, expected bool) {
		t.Helper()
		key := mijialan.ScopedCredentialKey(f.home.String(), did)
		for ns, want := range map[string]string{store.NamespaceMijiaToken: placementToken, store.NamespaceMijiaCloudSession: placementCloudToken} {
			data, found, err := secrets.Get(ctx, ns, key)
			if err != nil || found != expected || found && !strings.Contains(string(data), want) {
				t.Fatalf("unexpected stored state for %s, found=%v, err=%v", ns, found, err)
			}
		}
		if f.dev.tokens+f.dev.sessions != 0 {
			t.Fatal("persistent mode also wrote a file credential")
		}
	}
	q := f.session(t)
	body := placementBody(q, "104", 125, 145, "")
	f.post(t, body, 500)
	f.assertCount(t, 0)
	verify("104", false)
	if secrets.writes != 2 || f.dev.probes != 0 {
		t.Fatal("late failure was not atomic")
	}
	secrets.fail = false
	placed := f.post(t, body, 201)
	f.assertCount(t, 1)
	verify("104", true)
	// Rebinding an existing object must preserve its prior association when
	// saving credentials fails. Its QR grant stays usable for an explicit retry.
	path := "/api/items/" + placed.Item.Id.String() + "/mijia/bind"
	q = f.session(t)
	rebind := func(status int, want string) {
		t.Helper()
		w := do(t, f.srv, "POST", path, fmt.Sprintf(`{"sessionId":"%s","deviceId":"106"}`, q), f.cookie)
		checkPlacementResult(t, w, status)
		var did string
		if err := f.pool.QueryRow(ctx, `SELECT attrs #>> '{binding,deviceId}' FROM item WHERE id=$1`, placed.Item.Id).Scan(&did); err != nil || did != want {
			t.Fatalf("unexpected association, err=%v", err)
		}
	}
	secrets.fail = true
	rebind(500, "104")
	verify("106", false)
	verify("104", true)
	if f.dev.probes != 1 {
		t.Fatal("probed on rejected rebind")
	}
	secrets.fail = false
	rebind(200, "106")
	verify("106", true)
	f.assertCount(t, 1)
	if secrets.writes != 8 || f.dev.probes != 2 {
		t.Fatal("missing or repeated transaction or probe")
	}
}

func TestMijiaPlacementCrossHouseholdAndTypeConflict(t *testing.T) {
	f := newPlacementFixture(t)
	q := f.session(t)
	ctx := store.WithHousehold(context.Background(), f.home)
	// Same device ID in another family, even after normalization and across
	// device classes. No information about the owner may enter the conflict.
	f.fixture(t, `INSERT INTO item(household_id,type_key,name,attrs) VALUES($1,'mijia_desk_lamp','私有名称',
 '{"binding":{"deviceId":"000100","ip":"192.168.1.1","model":"mjtd01yl"}}')`, store.DefaultHouseholdID)
	body := placementBody(q, "100", 150, 150, "")
	w := do(t, f.srv, "POST", placementPath, body, f.cookie)
	checkPlacementResult(t, w, 409)
	for _, secret := range []string{"私有名称", "000100", "192.168.1.1", store.DefaultHouseholdID.String()} {
		if strings.Contains(w.Body.String(), secret) {
			t.Fatal("conflict exposed another household")
		}
	}
	key := store.StoredTypeKey(ctx, "mijia_sensor_th")
	f.fixture(t, `INSERT INTO item_type(key,name,kind,driver) VALUES($1,'已有模板','device','simulator')`, key)
	// Use a different, still-free device ID so the physical unique index
	// cannot mask a failure to reject the pre-existing template.
	freeSensor := placementBody(q, "107", 150, 150, "")
	f.post(t, freeSensor, 409)
	f.assertCount(t, 0)
	var unchanged bool
	if err := f.pool.QueryRow(ctx, "SELECT name='已有模板' AND driver='simulator' FROM item_type WHERE key=$1", key).Scan(&unchanged); err != nil || !unchanged {
		t.Fatalf("overwrote a conflicting template: %v", err)
	}
	// Even a byte-for-byte match created by a legacy custom template editor
	// has no server-issued marker and cannot be silently adopted.
	f.fixture(t, `UPDATE item_type SET name='米家温湿度传感器',driver=NULL,icons='sensor',default_width=8,default_depth=8
 WHERE key=$1`, key)
	f.post(t, freeSensor, 409)
	f.assertCount(t, 0)
	// The same session can still bind another eligible sensor.
	f.post(t, placementBody(q, "101", 130, 150, ""), 201)
	f.assertCount(t, 1)
	if f.dev.tokens+f.dev.sessions+f.dev.probes != 0 {
		t.Fatal("sensor conflict accessed lamp credentials or hardware")
	}
}
