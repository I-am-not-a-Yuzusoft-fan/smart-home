package api_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
	store "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
	storegen "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store/gen"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Use the same multi-household account store as the shipped server. No real drivers.
func multiServer(t *testing.T) (http.Handler, *pgxpool.Pool) { h, p, _ := multiWithHub(t); return h, p }
func multiWithHub(t *testing.T) (http.Handler, *pgxpool.Pool, *api.Hub) {
	t.Helper()
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("需要专用 PostgreSQL 测试库")
	}
	pool, e := pgxpool.New(context.Background(), dsn)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(pool.Close)
	handler := control.NewCommandHandler(pool, device.NewSimulatorAdapter(time.Millisecond, 0), time.Second)
	hub := api.NewHub(storegen.New(pool))
	hub.SetPool(pool)
	handler.SetBroadcaster(hub)
	accounts := api.NewPGAccountsWithPool(pool)
	srv := api.New(accounts, api.NewPGPlan(pool), api.NewPGItemTypes(pool), store.NewItems(pool), handler, api.NewSessionCodec("multi-integration-only", time.Hour), false, "test", slog.New(slog.NewTextHandler(io.Discard, nil)))
	handler.SetAuthorizer(srv.Authorize)
	srv.SetHub(hub)
	srv.SetButler(store.NewButlerStore(pool), nil)
	return srv.Router(), pool, hub
}

type identity struct {
	ID          string `json:"id"`
	HouseholdID string `json:"householdId"`
	InviteToken string `json:"inviteToken"`
	Username    string `json:"username"`
	session     *http.Cookie
}

func newAccount(t *testing.T, h http.Handler, pool *pgxpool.Pool, role string) identity {
	t.Helper()
	name := "local_" + uuid.NewString()[:15]
	body := fmt.Sprintf(`{"role":%q,"username":%q,"password":"test-only-furniture"}`, role, name)
	w := do(t, h, "POST", "/api/auth/register", body, nil)
	if w.Code != 201 {
		t.Fatalf("register %s: %d %s", role, w.Code, w.Body.String())
	}
	var a identity
	if err := json.Unmarshal(w.Body.Bytes(), &a); err != nil {
		t.Fatal(err)
	}
	a.session = sessionCookie(t, w)
	t.Cleanup(func() {
		ctx := context.Background()
		_, _ = pool.Exec(ctx, "delete from app_user where id=$1", a.ID)
		if role == "admin" {
			_, _ = pool.Exec(ctx, "delete from household where id=$1", a.HouseholdID)
		}
	})
	return a
}

func TestGroupCapacityExcludesDemo(t *testing.T) {
	h, pool := multiServer(t)
	for range 3 {
		newAccount(t, h, pool, "admin")
	}
	w := do(t, h, "POST", "/api/auth/register", fmt.Sprintf(`{"role":"admin","username":"cap_%s","password":"test-only-furniture"}`, uuid.NewString()[:12]), nil)
	if w.Code == 201 {
		var a identity
		_ = json.Unmarshal(w.Body.Bytes(), &a)
		_, _ = pool.Exec(t.Context(), "delete from app_user where id=$1", a.ID)
		_, _ = pool.Exec(t.Context(), "delete from household where id=$1", a.HouseholdID)
	}
	if w.Code != http.StatusConflict {
		t.Fatalf("fourth household should be refused, got %d", w.Code)
	}
}

func TestSessionIsRevokedAcrossServers(t *testing.T) {
	h, pool := multiServer(t)
	other, _ := multiServer(t)
	a := newAccount(t, h, pool, "member")
	if w := do(t, other, "GET", "/api/auth/me", "", a.session); w.Code != 200 {
		t.Fatal(w.Code)
	}
	w := do(t, h, "POST", "/api/auth/logout", "", a.session)
	if w.Code != 204 {
		t.Fatal(w.Code)
	}
	if w = do(t, other, "GET", "/api/auth/me", "", a.session); w.Code != 401 {
		t.Fatalf("旧终端登出后仍有会话 %d", w.Code)
	}
}

func TestLimitedInviteScopeAndRevocation(t *testing.T) {
	h, pool := multiServer(t)
	admin := newAccount(t, h, pool, "admin")
	member := newAccount(t, h, pool, "member")
	another := newAccount(t, h, pool, "member")
	other := newAccount(t, h, pool, "admin")
	expires := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	request := fmt.Sprintf(`{"restricted":true,"expiresAt":%q,"grants":[]}`, expires)
	w := do(t, h, "POST", "/api/household/invites", request, admin.session)
	if w.Code != 201 {
		t.Fatalf("issue invite: %d %s", w.Code, w.Body.String())
	}
	var out identity
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil || out.InviteToken == "" {
		t.Fatal("no token")
	}
	payload := fmt.Sprintf(`{"inviteToken":%q}`, out.InviteToken)
	if w = do(t, h, "POST", "/api/household/bind", payload, member.session); w.Code != 200 {
		t.Fatalf("redeem: %d %s", w.Code, w.Body.String())
	}
	if w = do(t, h, "POST", "/api/household/bind", payload, another.session); w.Code != 400 {
		t.Fatalf("used invite still valid: %d", w.Code)
	}
	for _, path := range []string{"/api/plan", "/api/modes", "/api/items/export", "/api/household/members", "/api/command-logs"} {
		if w = do(t, h, "GET", path, "", member.session); w.Code != 403 {
			t.Fatalf("limited member %s %d", path, w.Code)
		}
	}
	for _, op := range []struct{ method, path string }{{"GET", "/api/butler/model"}, {"PUT", "/api/butler/model"}, {"DELETE", "/api/butler/model"}, {"POST", "/api/butler/probe"}} {
		if w = do(t, h, op.method, op.path, "{}", member.session); w.Code != 403 {
			t.Errorf("limited member %s %s %d", op.method, op.path, w.Code)
		}
	}
	if w = do(t, h, "GET", "/api/item-types", "", member.session); w.Code != 200 || strings.TrimSpace(w.Body.String()) != "[]" {
		t.Errorf("member with no visible devices received templates (status %d)", w.Code)
	}
	path := "/api/household/members/" + member.ID
	if w = do(t, h, "PUT", path+"/policy", request, other.session); w.Code != 404 {
		t.Fatalf("foreign household policy %d", w.Code)
	}
	if w = do(t, h, "DELETE", path, "", admin.session); w.Code != 204 {
		t.Fatalf("revoke: %d", w.Code)
	}
	if w = do(t, h, "GET", "/api/items", "", member.session); w.Code != 401 {
		t.Fatalf("removed household member remains signed in: %d", w.Code)
	}
}

func TestVisibleSequenceAndRevoke(t *testing.T) {
	h, pool, hub := multiWithHub(t)
	other, _ := multiServer(t)
	a := newAccount(t, h, pool, "admin")
	b := newAccount(t, h, pool, "admin")
	server := httptest.NewServer(h)
	defer server.Close()
	conn := dialWS(t, server, a.session)
	snap := readEnvelope(t, conn)
	item := uuid.New()
	post := func(person identity, on bool) {
		hub.Broadcast(control.StateMessage{HouseholdID: uuid.MustParse(person.HouseholdID), ItemID: item, CapabilityKey: "on", Value: on, Source: "manual", UpdatedAt: time.Now()})
	}
	post(a, true)
	post(b, false)
	post(a, false)
	if e := readEnvelope(t, conn); e.Seq != snap.Seq+1 || e.Type != "state" {
		t.Fatalf("first state %+v", e)
	}
	if e := readEnvelope(t, conn); e.Seq != snap.Seq+2 || e.Type != "state" {
		t.Fatalf("second state %+v", e)
	}
	if w := do(t, other, "POST", "/api/auth/logout", "", a.session); w.Code != 204 {
		t.Fatal(w.Code)
	}
	post(a, true)
	if e := readEnvelope(t, conn); e.Type != "access_changed" {
		t.Fatalf("revoked connection received %s", e.Type)
	}
}

func placeForTest(t *testing.T, pool *pgxpool.Pool, owner identity, room string) string {
	t.Helper()
	id := uuid.NewString()
	_, err := pool.Exec(t.Context(), `INSERT INTO item(id,household_id,name,type_key,room_hash,attrs) VALUES
    ($1,$2,'回归样灯','lamp',NULLIF($3,''),'{"binding":{"did":"sample-local-only"}}'::jsonb)`, id, owner.HouseholdID, room)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func TestCopyStaysInsideCurrentHome(t *testing.T) {
	h, pool, _ := multiWithHub(t)
	a := newAccount(t, h, pool, "admin")
	b := newAccount(t, h, pool, "admin")
	id := placeForTest(t, pool, a, "")
	payload := fmt.Sprintf(`{"version":1,"itemIds":[%q],"wallIds":[],"action":"copy","x":20,"y":20,"degrees":0}`, id)
	if w := do(t, h, "POST", "/api/plan/selection", payload, b.session); w.Code != 409 {
		t.Fatalf("foreign selection must conflict: %d", w.Code)
	}
	w := do(t, h, "POST", "/api/plan/selection", payload, a.session)
	if w.Code != 200 {
		t.Fatalf("own copy failed %d %s", w.Code, w.Body.String())
	}
	var out struct {
		ItemIDs []string `json:"itemIds"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil || len(out.ItemIDs) != 1 {
		t.Fatalf("copy result %s", w.Body.String())
	}
	w = do(t, h, "GET", "/api/items", "", a.session)
	if !strings.Contains(w.Body.String(), out.ItemIDs[0]) {
		t.Fatal("copy disappeared from original household")
	}
}

func TestRestrictedReadsAndMovedItem(t *testing.T) {
	h, pool := multiServer(t)
	a := newAccount(t, h, pool, "admin")
	m := newAccount(t, h, pool, "member")
	id := placeForTest(t, pool, a, "named")
	private := placeForTest(t, pool, a, "study")
	if w := do(t, h, "POST", "/api/household/bind", fmt.Sprintf(`{"inviteToken":%q}`, a.InviteToken), m.session); w.Code != 200 {
		t.Fatal(w.Code)
	}
	p := fmt.Sprintf(`{"restricted":true,"grants":[{"itemId":%q,"control":false}]}`, id)
	w := do(t, h, "PUT", "/api/household/members/"+m.ID+"/policy", p, a.session)
	if w.Code != 200 {
		t.Fatalf("limit member %d %s", w.Code, w.Body.String())
	}
	w = do(t, h, "GET", "/api/items", "", m.session)
	if !strings.Contains(w.Body.String(), id) || strings.Contains(w.Body.String(), private) || strings.Contains(w.Body.String(), "sample-local-only") {
		t.Fatalf("expected only one redacted item: %s", w.Body.String())
	}
	if w = do(t, h, "GET", "/api/items/"+private+"/states", "", m.session); w.Code != 403 {
		t.Fatal(w.Code)
	}
	for _, room := range []string{"moved", "named"} {
		if _, err := pool.Exec(t.Context(), "update item set room_hash=$1 where id=$2", room, id); err != nil {
			t.Fatal(err)
		}
		if w = do(t, h, "GET", "/api/items", "", m.session); w.Code != 200 || strings.Contains(w.Body.String(), id) {
			t.Fatal("grant revived without review")
		}
	}
}

func TestSameCustomTypeKeyIndependentInTwoHomes(t *testing.T) {
	h, pool := multiServer(t)
	a := newAccount(t, h, pool, "admin")
	b := newAccount(t, h, pool, "admin")
	key := "test_room_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	t.Cleanup(func() {
		for _, a := range []identity{a, b} {
			do(t, h, "DELETE", "/api/item-types/"+key, "", a.session)
		}
	})
	w := do(t, h, "POST", "/api/item-types", validItemTypeBody(key), a.session)
	if w.Code != 201 {
		t.Fatalf("first home %d %s", w.Code, w.Body.String())
	}
	if strings.Contains(do(t, h, "GET", "/api/item-types", "", b.session).Body.String(), key) {
		t.Fatal("custom template visible outside its household")
	}
	w = do(t, h, "POST", "/api/item-types", validItemTypeBody(key), b.session)
	if w.Code != 201 {
		t.Fatalf("second home %d %s", w.Code, w.Body.String())
	}
}

func TestButlerPreviewScopeAndSafety(t *testing.T) {
	h, pool := multiServer(t)
	other, _ := multiServer(t)
	a := newAccount(t, h, pool, "admin")
	b := newAccount(t, h, pool, "admin")
	id := placeForTest(t, pool, a, "living")
	for _, q := range []string{
		`INSERT INTO room_name(household_id,polygon_hash,name,kind) VALUES($1,'living','客厅','living')`,
		`UPDATE item SET attrs='{}',name='客厅主灯' WHERE household_id=$1`,
		`INSERT INTO item(household_id,name,type_key,room_hash) VALUES($1,'室温','sensor_th','living')`,
		`INSERT INTO capability_state(item_id,capability_key,value,source,updated_at)
    SELECT id,CASE type_key WHEN 'lamp' THEN 'on' ELSE 'temperature' END,CASE type_key WHEN 'lamp' THEN 'false' ELSE '23.5' END::jsonb,'device',now() FROM item WHERE household_id=$1`,
	} {
		if _, err := pool.Exec(t.Context(), q, a.HouseholdID); err != nil {
			t.Fatal(err)
		}
	}
	type preview struct {
		Reply             string
		ConfirmationToken string
		Actions           []struct {
			ItemID, CapabilityKey string
			Value                 any
		}
	}
	parse := func(text string) preview {
		t.Helper()
		w := do(t, h, "POST", "/api/butler/parse", fmt.Sprintf(`{"utterance":%q}`, text), a.session)
		var got preview
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || w.Code != 200 {
			t.Fatalf("解析失败 %d %s", w.Code, w.Body.String())
		}
		return got
	}
	for _, text := range []string{"除了客厅，关掉所有的灯", "不要打开客厅主灯", "关闭这里所有灯", "把客厅主灯先开再关",
		"别把客厅主灯关掉", "只留客厅主灯，关闭全部灯", "除客厅外，打开其他灯", "请勿开启客厅主灯", "关掉客厅主灯了吗？", "明天打开客厅主灯", "能 否 不 要 关 掉 客 厅 主 灯", "响铃之前关闭客厅主灯", "打开客厅主灯，关闭开关", "客厅主灯开着吗", "请保留客厅主灯，关掉其他灯", "除 了 客厅关掉所有灯", "只关灯", "只打开客厅的全部灯"} {
		if got := parse(text); len(got.Actions) > 0 || got.ConfirmationToken != "" {
			t.Errorf("歧义或否定指令不应产生动作 %s", text)
		}
	}
	for _, text := range []string{"只关客厅主灯", "请只打开客厅主灯"} {
		got := parse(text)
		if len(got.Actions) != 1 || got.Actions[0].ItemID != id || got.Actions[0].Value != strings.Contains(text, "开") || got.ConfirmationToken == "" || !strings.Contains(got.Reply, "保持原状") {
			t.Errorf("未精确匹配限定操作 %s %+v", text, got)
		}
	}
	if got := parse("客厅现在温度是多少"); len(got.Actions) > 0 || !strings.Contains(got.Reply, "23.5") || !strings.Contains(got.Reply, "模拟") {
		t.Errorf("只读查询结果不符 %+v", got)
	}
	if _, err := pool.Exec(t.Context(), `UPDATE capability_state SET updated_at=now()-interval '61 seconds' WHERE capability_key='temperature' AND item_id IN (SELECT id FROM item WHERE household_id=$1)`, a.HouseholdID); err != nil {
		t.Fatal(err)
	}
	if got := parse("客厅室温几度？"); len(got.Actions) > 0 || !strings.Contains(got.Reply, "过期") {
		t.Errorf("未提示过期 %s", got.Reply)
	}
	exec := func(c *http.Cookie, token string, value bool) int {
		w := do(t, other, "POST", "/api/butler/execute", fmt.Sprintf(`{"confirmationToken":%q,"actions":[{"itemId":%q,"capabilityKey":"on","value":%t}]}`, token, id, value), c)
		if w.Code == 200 && !strings.Contains(w.Body.String(), `"status":"ok"`) {
			t.Errorf("有效计划执行失败 %s", w.Body.String())
		}
		return w.Code
	}
	if status := exec(a.session, "", true); status != 409 {
		t.Errorf("手写计划未拒绝 %d", status)
	}
	got := parse("打开客厅主灯")
	if len(got.Actions) != 1 || got.Actions[0].ItemID != id || got.ConfirmationToken == "" {
		t.Fatalf("missing preview %+v", got)
	}
	if exec(b.session, got.ConfirmationToken, true) != 409 || exec(a.session, got.ConfirmationToken, false) != 409 {
		t.Fatal("确认未绑定用户及动作")
	}
	if _, err := pool.Exec(t.Context(), `UPDATE capability_state SET updated_at=clock_timestamp() WHERE item_id=$1`, id); err != nil {
		t.Fatal(err)
	}
	if exec(a.session, got.ConfirmationToken, true) != 409 {
		t.Fatal("旧状态的确认仍可执行")
	}
	got = parse("打开客厅主灯")
	if exec(a.session, got.ConfirmationToken, true) != 200 || exec(a.session, got.ConfirmationToken, true) != 409 {
		t.Fatal("跨实例一次确认语义失败")
	}
	_ = placeForTest(t, pool, a, "second")
	if _, err := pool.Exec(t.Context(), `INSERT INTO room_name(household_id,polygon_hash,name,kind) VALUES($1,'second','书房','study')`, a.HouseholdID); err != nil {
		t.Fatal(err)
	}
	if got := parse("打开书房和客厅的灯"); len(got.Actions) > 0 || got.ConfirmationToken != "" {
		t.Error("multi-room query issued a token")
	}
	if _, err := pool.Exec(t.Context(), `UPDATE room_name SET name='客厅' WHERE household_id=$1 AND polygon_hash='second'`, a.HouseholdID); err != nil {
		t.Fatal(err)
	}
	if got := parse("打开客厅主灯"); len(got.Actions) > 0 || got.ConfirmationToken != "" {
		t.Error("duplicate room name issued a token")
	}
}

func TestCredentialRetentionAndRevisionIndependence(t *testing.T) {
	h, pool := multiServer(t)
	a := newAccount(t, h, pool, "admin")
	b := newAccount(t, h, pool, "admin")
	configs := store.NewRuntimeConfigStore(pool, "local integration key", "shared-epoch", 7*24*time.Hour)
	other := store.NewRuntimeConfigStore(pool, "local integration key", "previous-epoch", 7*24*time.Hour)
	ctx := t.Context()
	keyA, keyB, keyC := a.HouseholdID+":one", b.HouseholdID+":two", b.HouseholdID+":old"
	defer func() {
		_, _ = pool.Exec(context.Background(), "DELETE FROM runtime_secret_config WHERE config_key=ANY($1)", []string{keyA, keyB, keyC})
	}()
	for _, key := range []string{keyA, keyB, keyC} {
		cfg := configs
		if key == keyC {
			cfg = other
		}
		if err := cfg.Put(ctx, store.NamespaceMijiaToken, key, nil, []byte("local-only")); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := pool.Exec(ctx, "UPDATE runtime_secret_config SET last_active_at=now()-interval '5 days' WHERE config_key=ANY($1)", []string{keyA, keyB}); err != nil {
		t.Fatal(err)
	}
	if err := configs.TouchUserActivity(ctx, uuid.MustParse(a.ID)); err != nil {
		t.Fatal(err)
	}
	if _, err := configs.PurgeStale(ctx); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{keyA, keyB, keyC} {
		var recent bool
		if err := pool.QueryRow(ctx, "SELECT last_active_at>now()-interval '1 day' FROM runtime_secret_config WHERE config_key=$1", key).Scan(&recent); err != nil || recent != (key != keyB) {
			t.Errorf("incorrect household renewal or premature cleanup: err=%v recent=%v", err, recent)
		}
	}
}

func TestPersonalCheckInAndWarningIsolation(t *testing.T) {
	h, pool := multiServer(t)
	admin := newAccount(t, h, pool, "admin")
	child := newAccount(t, h, pool, "member")
	other := newAccount(t, h, pool, "admin")
	bind := fmt.Sprintf(`{"inviteToken":%q}`, admin.InviteToken)
	if w := do(t, h, "POST", "/api/household/bind", bind, child.session); w.Code != 200 {
		t.Fatal(w.Code)
	}
	path := "/api/household/inbox"
	send := func(to string) int {
		return do(t, h, "POST", path, fmt.Sprintf(`{"kind":"arrived","to":%q}`, to), child.session).Code
	}
	if got := send(other.ID); got != 403 {
		t.Fatalf("foreign recipient status=%d", got)
	}
	if got := send(admin.ID); got != 204 {
		t.Fatalf("own recipient status=%d", got)
	}
	get := func(a identity) []struct{ ID, Kind, Status string } {
		t.Helper()
		w := do(t, h, "GET", path, "", a.session)
		var out struct {
			Events []struct{ ID, Kind, Status string }
		}
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &out) != nil {
			t.Fatalf("收件箱 %d %s", w.Code, w.Body.String())
		}
		return out.Events
	}
	events := get(admin)
	if len(events) != 1 || events[0].Kind != "arrived" || len(get(other)) != 0 {
		t.Fatal("家庭隔离失败")
	}
	change := func(a identity, status string) int {
		return do(t, h, "PUT", path+"/"+events[0].ID, fmt.Sprintf(`{"status":%q}`, status), a.session).Code
	}
	if change(other, "accepted") != 409 || change(child, "accepted") != 409 || change(admin, "delivered") != 204 || change(admin, "accepted") != 204 || change(child, "withdrawn") != 204 || change(admin, "resolved") != 409 {
		t.Fatal("非法状态变化")
	}
	if w := do(t, h, "PUT", path, `{"paused":true}`, child.session); w.Code != 204 || send(admin.ID) != 403 {
		t.Fatal("暂停失败")
	}
	quiet := "/api/household/quiet"
	settings := fmt.Sprintf(`{"start":"22:30","end":"07:00","volume":20,"timeZone":"Asia/Shanghai","backupId":%q}`, child.ID)
	if w := do(t, h, "PUT", quiet, settings, child.session); w.Code != 403 {
		t.Fatal(w.Code)
	}
	if w := do(t, h, "PUT", quiet, settings, admin.session); w.Code != 204 {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
	lamp := placeForTest(t, pool, admin, "living")
	for i := 0; i < 3; i++ {
		if _, err := pool.Exec(t.Context(), `INSERT INTO capability_state(item_id,capability_key,value,source,updated_at) VALUES($1,'overheated','true','device',now()) ON CONFLICT(item_id,capability_key) DO UPDATE SET updated_at=now()`, lamp); err != nil {
			t.Fatal(err)
		}
	}
	if v := get(admin); len(v) != 2 || v[0].Kind != "warning" || len(get(child)) != 1 || len(get(other)) != 0 {
		t.Fatalf("warning deduplication or visibility: %+v", v)
	}
	if _, err := pool.Exec(t.Context(), "UPDATE household_event SET created_at=now()-interval '11 minutes' WHERE household_id=$1 AND kind='warning'", admin.HouseholdID); err != nil {
		t.Fatal(err)
	}
	if len(get(child)) != 2 {
		t.Fatal("备用接收人未见待接手事件")
	}
}

func TestRoomPermissionEndsWhenRoomIsRemoved(t *testing.T) {
	h, pool := multiServer(t)
	a := newAccount(t, h, pool, "admin")
	m := newAccount(t, h, pool, "member")
	plan := api.NewPGPlan(pool)
	ctx := store.WithHousehold(t.Context(), uuid.MustParse(a.HouseholdID))
	if err := plan.UpsertRoomName(ctx, "study", "书房", "study"); err != nil {
		t.Fatal(err)
	}
	id := placeForTest(t, pool, a, "study")
	if w := do(t, h, "POST", "/api/household/bind", fmt.Sprintf(`{"inviteToken":%q}`, a.InviteToken), m.session); w.Code != 200 {
		t.Fatal(w.Code)
	}
	grant := fmt.Sprintf(`{"restricted":true,"grants":[{"itemId":%q,"control":true}]}`, id)
	if w := do(t, h, "PUT", "/api/household/members/"+m.ID+"/policy", grant, a.session); w.Code != 200 {
		t.Fatal(w.Code)
	}
	if n, err := plan.DeleteRoomName(ctx, "study"); err != nil || n != 1 {
		t.Fatal("删除房间失败")
	}
	if w := do(t, h, "GET", "/api/items", "", m.session); w.Code != 200 || strings.Contains(w.Body.String(), id) {
		t.Fatal("删除房间后旧授权仍然有效")
	}
}

func TestSeparateHomesDoNotShareLayoutLock(t *testing.T) {
	h, pool := multiServer(t)
	a := newAccount(t, h, pool, "admin")
	b := newAccount(t, h, pool, "admin")
	ctx := store.WithHousehold(t.Context(), uuid.MustParse(a.HouseholdID))
	err := store.WithLayoutTx(ctx, pool, func(tx pgx.Tx) error {
		other, cancel := context.WithTimeout(store.WithHousehold(ctx, uuid.MustParse(b.HouseholdID)), 2*time.Second)
		defer cancel()
		return store.WithLayoutTx(other, pool, func(tx pgx.Tx) error { return nil })
	})
	if err != nil {
		t.Fatal("跨家庭布局锁互相阻塞", err)
	}
}
