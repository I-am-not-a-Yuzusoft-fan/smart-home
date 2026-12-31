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
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/crypto/bcrypt"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/policy"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

type agentClient struct {
	server           *api.Server
	pool             *pgxpool.Pool
	srv              http.Handler
	home, user, page uuid.UUID
	cookie           *http.Cookie
	revision         int
	access           string
	planner          *policy.LLMClient
	wrapCommands     func(api.CommandHandler) api.CommandHandler
}

func TestAgentPreviewPlanWholeUndo(t *testing.T) {
	a := agentSetup(t, "latest")
	a.call(t, "GET", "/api/plan", "", 200)
	body := `{"version":1,"walls":[
        {"ax":10,"ay":10,"bx":610,"by":10,"thickness":20,"openings":[{"kind":"window","offset":40,"width":130}]},
        {"ax":10,"ay":10,"bx":10,"by":610,"thickness":20},
        {"ax":10,"ay":610,"bx":610,"by":610,"thickness":20},
        {"ax":610,"ay":10,"bx":610,"by":610,"thickness":20},
        {"ax":210,"ay":10,"bx":210,"by":610,"thickness":12},
        {"ax":10,"ay":310,"bx":610,"by":310,"thickness":12,"openings":[{"kind":"door","offset":230,"width":80}]}
    ]}`
	const preview = "/api/agent/plan/preview"
	a.call(t, "POST", preview, body, 403)
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"trace":true}`, 200)
	a.call(t, "POST", preview, strings.Replace(body, `"walls":`, `"masks":[],"walls":`, 1), 400)
	a.call(t, "POST", preview, strings.Replace(body, `"walls":`, `"data":"pretend bitmap","walls":`, 1), 400)
	a.call(t, "POST", preview, strings.Replace(body, `"width":130`, `"width":900`, 1), 400)
	a.call(t, "POST", preview, strings.Replace(body, `"version":1`, `"version":5`, 1), 409)
	a.call(t, "POST", preview, strings.Replace(body, `"bx":210,"by":610`, `"bx":210,"by":604`, 1), 400)
	s := a.call(t, "POST", preview, body, 200)
	var ticket struct {
		Token    string `json:"token"`
		Rooms    int    `json:"rooms"`
		Segments int    `json:"segments"`
		Doors    int    `json:"doors"`
		Windows  int    `json:"windows"`
	}
	if err := json.Unmarshal([]byte(s), &ticket); err != nil || ticket.Token == "" || ticket.Rooms != 4 ||
		ticket.Segments != 7 || ticket.Doors != 1 || ticket.Windows != 1 {
		t.Fatalf("预览应展示四个区域、交叉切分后七段墙及一门一窗: %s", s)
	}
	if s := a.call(t, "GET", "/api/plan", "", 200); !strings.Contains(s, `"walls":[]`) {
		t.Fatalf("预览写入了户型: %s", s)
	}
	apply := `{"token":"` + ticket.Token + `",` + body[1:]
	a.call(t, "POST", "/api/agent/plan", strings.Replace(apply, `"width":130`, `"width":110`, 1), 409)
	a.call(t, "POST", "/api/agent/plan", apply, 200)
	a.call(t, "POST", "/api/agent/plan", apply, 409)
	if s := a.call(t, "GET", "/api/plan", "", 200); !strings.Contains(s, `"kind":"door"`) || !strings.Contains(s, `"kind":"window"`) {
		t.Fatalf("门窗未写入: %s", s)
	}
	a.call(t, "POST", preview, strings.Replace(body, `"version":1`, `"version":2`, 1), 409)
	a.call(t, "POST", "/api/plan/history", `{"action":"undo"}`, 204)
	if s := a.call(t, "GET", "/api/plan", "", 200); !strings.Contains(s, `"walls":[]`) || !strings.Contains(s, `"openings":[]`) {
		t.Fatalf("墙和开口未整体撤销: %s", s)
	}
}

func TestAgentObservedTransitions(t *testing.T) {
	a := agentSetup(t, "latest")
	id := a.lamp(t)
	path := "/api/agent/insights/" + id.String()
	a.call(t, "GET", path, "", 403)
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"inventory":true}`, 200)
	var empty struct {
		WindowStart time.Time `json:"windowStart"`
		WindowEnd   time.Time `json:"windowEnd"`
		Samples     int       `json:"samples"`
		Partial     bool      `json:"partial"`
	}
	if err := json.Unmarshal([]byte(a.call(t, "GET", path, "", 200)), &empty); err != nil ||
		empty.WindowEnd.Sub(empty.WindowStart) != 30*time.Minute || empty.Samples != 0 || !empty.Partial {
		t.Fatalf("无记录不能推断半小时内设备未开关: %+v", empty)
	}
	a.fixture(t, `INSERT INTO state_history(item_id,capability_key,value,source,recorded_at)
        SELECT $1,'on',to_jsonb(n IN (1,2,4)),'device',now()-interval '1 minute'*(8-n)
        FROM generate_series(1,4) n`, id)
	t.Cleanup(func() { a.fixture(t, "DELETE FROM state_history WHERE item_id=$1", id) })
	s := a.call(t, "GET", path, "", 200)
	if !strings.Contains(s, `"starts":1`) || !strings.Contains(s, `"partial":true`) || !strings.Contains(s, `"missingBaseline":true`) {
		t.Fatalf("无前序值，首次 true 未必是开机: %s", s)
	}
	a.fixture(t, `INSERT INTO state_history(item_id,capability_key,value,source,recorded_at) VALUES($1,'on','false','device',now()-interval '40 minutes')`, id)
	a.fixture(t, `INSERT INTO capability_state(item_id,capability_key,value,source,updated_at) VALUES
	    ($1,'device_temperature','37.2','device',now()),($1,'overheated','false','device',now())`, id)
	a.fixture(t, `UPDATE state_history SET source='automation' WHERE item_id=$1 AND recorded_at=(SELECT max(recorded_at) FROM state_history WHERE item_id=$1)`, id)
	a.fixture(t, `INSERT INTO command_log (request_id,household_id,item_id,capability_key,target,status,source,created_by,created_at)
        SELECT gen_random_uuid(),$1,$2,'on',to_jsonb(n<>3),'ok','manual',CASE WHEN n=4 THEN NULL ELSE $3::uuid END,
               now() - CASE WHEN n=5 THEN interval '31 minutes' ELSE interval '5 minutes' END
        FROM generate_series(1,5) n`, a.home, id, a.user)
	s = a.call(t, "GET", path, "", 200)
	if !strings.Contains(s, `"starts":2`) || !strings.Contains(s, `"stops":1`) ||
		!strings.Contains(s, `"reportedStarts":1`) || !strings.Contains(s, `"device_temperature"`) ||
		!strings.Contains(s, `"commandsOn":2`) || !strings.Contains(s, `"commandsOff":1`) {
		t.Fatalf("重复 true 不应多计：%s", s)
	}
	a.call(t, "GET", "/api/agent/insights/00000000-0000-4000-8000-000000000301", "", 404)
}

func TestAgentTruncatedHistoryAndMissingSamples(t *testing.T) {
	a := agentSetup(t, "latest")
	id := a.lamp(t)
	path := "/api/agent/insights/" + id.String()
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"inventory":true}`, 200)
	a.fixture(t, `INSERT INTO state_history(item_id,capability_key,value,source,recorded_at) VALUES
        ($1,'on','false','device',now()-interval '31 minutes'),
        ($1,'on','false','timeout',now()-interval '28 minutes'),
        ($1,'on','true','device',now()-interval '25 minutes')`, id)
	if s := a.call(t, "GET", path, "", 200); !strings.Contains(s, `"starts":0`) || !strings.Contains(s, `"invalidSamples":1`) {
		t.Fatalf("超时记录两侧不能推测设备已启动: %s", s)
	}
	a.fixture(t, `DELETE FROM state_history WHERE item_id=$1 AND recorded_at>now()-interval '30 minutes'`, id)
	a.fixture(t, `INSERT INTO state_history(item_id,capability_key,value,source,recorded_at)
        SELECT $1,'on','true','device',now()-interval '1 second'*n FROM generate_series(1,501) n`, id)
	a.fixture(t, `INSERT INTO command_log (request_id,household_id,item_id,capability_key,target,status,source,created_by,created_at)
        SELECT gen_random_uuid(),$1,$2,'on','true','ok','manual',$3,now()-interval '1 second'*n
        FROM generate_series(1,501) n`, a.home, id, a.user)
	if s := a.call(t, "GET", path, "", 200); !strings.Contains(s, `"starts":1`) || !strings.Contains(s, `"samples":501`) ||
		!strings.Contains(s, `"partial":false`) || !strings.Contains(s, `"commandsPartial":false`) {
		t.Fatalf("恰好 501 条应保留前序值且不标截断: %s", s)
	}
	a.fixture(t, `INSERT INTO state_history(item_id,capability_key,value,source,recorded_at)
        VALUES ($1,'on','true','device',now()-interval '9 minutes')`, id)
	a.fixture(t, `INSERT INTO command_log (request_id,household_id,item_id,capability_key,target,status,source,created_by,created_at)
        VALUES (gen_random_uuid(),$1,$2,'on','false','ok','manual',$3,now()-interval '9 minutes')`, a.home, id, a.user)
	if s := a.call(t, "GET", path, "", 200); !strings.Contains(s, `"starts":0`) || !strings.Contains(s, `"historyLimited":true`) ||
		!strings.Contains(s, `"commandsPartial":true`) || !strings.Contains(s, `"commandsOn":501`) || !strings.Contains(s, `"commandsOff":0`) {
		t.Fatalf("超过上限应提示截断且不跨越缺口计数: %s", s)
	}
}

func TestAgentReminderAndSingleUseApproval(t *testing.T) {
	a := agentSetup(t, "latest")
	id := a.lamp(t)
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"inventory":true,"memory":true,"reminders":true,"lights":true}`, 200)
	var account struct {
		Now time.Time `json:"now"`
	}
	if err := json.Unmarshal([]byte(a.call(t, "GET", "/api/agent", "", 200)), &account); err != nil {
		t.Fatal(err)
	}
	minute := account.Now.Hour()*60 + account.Now.Minute()
	path := "/api/agent/memory/" + id.String()
	a.call(t, "PUT", path, fmt.Sprintf(`{"minute":%d,"target":true}`, minute), 200)
	if s := a.call(t, "GET", "/api/agent/tick", "", 200); !strings.Contains(s, `"due":1`) || strings.Contains(s, "阅读灯") {
		t.Fatalf("提醒心跳只能返回数量：%s", s)
	}
	prepare := func() string {
		var reply struct {
			Token string `json:"token"`
		}
		body := a.call(t, "POST", "/api/agent/preview", `{"itemId":"`+id.String()+`"}`, 200)
		if err := json.Unmarshal([]byte(body), &reply); err != nil || reply.Token == "" {
			t.Fatalf("预览失败: %s", body)
		}
		return `{"token":"` + reply.Token + `","itemId":"` + id.String() + `"}`
	}
	discarded := prepare()
	var cancel struct {
		Token string `json:"token"`
	}
	if err := json.Unmarshal([]byte(discarded), &cancel); err != nil {
		t.Fatal(err)
	}
	a.call(t, "DELETE", "/api/agent/preview", `{"token":"`+cancel.Token+`"}`, 200)
	a.call(t, "POST", "/api/agent/confirm", discarded, 409)
	timedOut := prepare()
	a.fixture(t, "UPDATE agent_profile SET pending_until=now()-interval '1 minute' WHERE owner_id=$1", a.user)
	a.call(t, "POST", "/api/agent/confirm", timedOut, 409)
	expired := prepare()
	a.fixture(t, "UPDATE capability_state SET updated_at=now() WHERE item_id=$1", id)
	a.call(t, "POST", "/api/agent/confirm", expired, 409)
	revoked := prepare()
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":false,"inventory":true,"memory":true,"reminders":true,"lights":true}`, 200)
	a.call(t, "POST", "/api/agent/confirm", revoked, 403)
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"inventory":true,"memory":true,"reminders":true,"lights":true}`, 200)
	a.call(t, "POST", "/api/agent/confirm", revoked, 409)
	grant := prepare()
	if s := a.call(t, "GET", "/api/agent", "", 200); !strings.Contains(s, `"on":false`) {
		t.Fatal("预览不能下发命令")
	}
	const n = 5
	responses := make(chan int, n)
	for k := 0; k < n; k++ {
		go func() { responses <- a.request("POST", "/api/agent/confirm", grant).Code }()
	}
	success := 0
	for k := 0; k < n; k++ {
		switch status := <-responses; status {
		case 200:
			success++
		case 409:
		default:
			t.Fatalf("重复请求应为冲突，实际 %d", status)
		}
	}
	if success != 1 {
		t.Fatalf("只能有一次成功，实际 %d", success)
	}
	if s := a.call(t, "GET", "/api/agent", "", 200); !strings.Contains(s, `"on":true`) {
		t.Fatal("确认后未同步成功")
	}
	a.call(t, "POST", path+"/respond", `{"choice":"done"}`, 200)
	if s := a.call(t, "GET", "/api/agent/tick", "", 200); !strings.Contains(s, `"due":0`) {
		t.Fatal("处理后不再重复提醒")
	}
}

func (a agentClient) fixture(t *testing.T, sql string, args ...any) {
	t.Helper()
	if _, err := a.pool.Exec(context.Background(), sql, args...); err != nil {
		t.Fatal(err)
	}
}

func (a agentClient) lamp(t *testing.T) uuid.UUID {
	t.Helper()
	id := uuid.New()
	a.fixture(t, "INSERT INTO item (id,type_key,name,household_id) VALUES($1,'lamp','阅读灯',$2)", id, a.home)
	a.fixture(t, "INSERT INTO capability_state(item_id,capability_key,value,source,updated_at) VALUES($1,'on','false','manual',now())", id)
	return id
}

func TestAgentLearnsOnlyConsentedPersonalActions(t *testing.T) {
	a := agentSetup(t, "latest")
	id := a.lamp(t)
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"inventory":true,"learn":true}`, 200)
	// Same item, same time each day. Exclude automation, another member and repeated taps.
	a.fixture(t, `INSERT INTO command_log (request_id,household_id,item_id,capability_key,target,status,source,created_by,created_at)
        SELECT gen_random_uuid(),$1,$2,'on','true','ok',CASE WHEN n=3 THEN 'automation' ELSE 'manual' END,
               CASE WHEN n=4 THEN NULL ELSE $3::uuid END,
               date_trunc('day',now()) - interval '1 day' * least(n,5) + interval '12 hours'
        FROM generate_series(1,7) as n`, a.home, id, a.user)
	if s := a.call(t, "GET", "/api/agent", "", 200); strings.Contains(s, `"days":`) {
		t.Fatal("不得学习同意前的历史")
	}
	a.fixture(t, `UPDATE agent_profile SET learn_from=now()-interval '8 days' WHERE owner_id=$1`, a.user)
	if s := a.call(t, "GET", "/api/agent", "", 200); !strings.Contains(s, `"days":3`) {
		t.Fatalf("只统计本人手动操作的三个日期: %s", s)
	}
	if s := a.call(t, "PUT", "/api/agent/memory/"+id.String(), `{"muted":true}`, 200); strings.Contains(s, `"days":`) {
		t.Fatal("忽略后不能返回建议")
	}
	if s := a.call(t, "PUT", "/api/agent/memory/"+id.String(), `{"muted":false}`, 200); strings.Contains(s, `"days":`) {
		t.Fatal("取消忽略后必须重新学习")
	}
	a.call(t, "DELETE", "/api/agent", "", 200)
	if s := a.call(t, "GET", "/api/agent", "", 200); strings.Contains(s, "阅读灯") {
		t.Fatal("清除后应立即关闭 Agent")
	}
}

func agentSetup(t *testing.T, channel string) agentClient {
	t.Helper()
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("需要单独 PostgreSQL 测试库")
	}
	ctx := context.Background()
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		t.Fatal(err)
	}
	cfg.MaxConns = 10
	if os.Getenv("AGENT_LOAD_DIAGNOSTICS") == "1" {
		cfg.ConnConfig.Tracer = agentLoadTracer{}
	}
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	a := agentClient{pool: pool, home: uuid.New(), user: uuid.New(), page: uuid.New()}
	if _, err = pool.Exec(ctx, "INSERT INTO household(id,name,invite_token) VALUES($1,'Agent测试',$2)", a.home, uuid.NewString()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = pool.Exec(ctx, "DELETE FROM state_history WHERE item_id IN (SELECT id FROM item WHERE household_id=$1)", a.home)
		_, _ = pool.Exec(ctx, "DELETE FROM command_log WHERE household_id=$1", a.home)
		_, _ = pool.Exec(ctx, "DELETE FROM app_user WHERE household_id=$1", a.home)
		_, _ = pool.Exec(ctx, "DELETE FROM household WHERE id=$1", a.home)
	})
	if _, err = pool.Exec(ctx, "INSERT INTO plan_meta (id,household_id,version) VALUES(1,$1,1)", a.home); err != nil {
		t.Fatal(err)
	}
	a.serve(t, channel)
	a.login(t, "admin")
	return a
}

func (a *agentClient) serve(t *testing.T, channel string) {
	t.Helper()
	pool := a.pool
	t.Setenv("RELEASE_CHANNEL", channel)
	t.Setenv("AGENT_ENABLED", "true")
	session := api.NewSessionCodec("agent-test", time.Hour)
	handler := control.NewCommandHandler(pool, device.NewSimulatorAdapter(time.Millisecond, 0), time.Second)
	var commands api.CommandHandler = handler
	if a.wrapCommands != nil {
		commands = a.wrapCommands(commands)
	}
	s := api.New(api.NewPGAccountsWithPool(pool), api.NewPGPlan(pool), api.NewPGItemTypes(pool), store.NewItems(pool),
		commands, session, false, "test",
		slog.New(slog.NewTextHandler(io.Discard, nil)))
	s.ConfigureDeployment(api.DeploymentOptions{Demo: true, Channel: channel})
	handler.SetAuthorizer(s.Authorize)
	if a.planner != nil {
		s.SetButler(nil, a.planner)
	}
	if os.Getenv("RUN_AGENT_BROWSER") == "1" {
		s.SetStaticDir(agentTestBuild())
	}
	a.server = s
	a.srv = s.Router()
}

func (a *agentClient) login(t *testing.T, role string) {
	t.Helper()
	user := "agent-" + a.user.String()[:12]
	pass := uuid.NewString()
	hash, err := bcrypt.GenerateFromPassword([]byte(pass), bcrypt.MinCost)
	if err != nil {
		t.Fatal(err)
	}
	a.fixture(t, `INSERT INTO app_user (id,username,display_name,password_hash,role,household_id)
          VALUES($1,$2,'Agent用户',$3,$4,$5)
          ON CONFLICT(id) DO UPDATE SET password_hash=EXCLUDED.password_hash`, a.user, user, string(hash), role, a.home)
	req := httptest.NewRequest("POST", "/api/auth/login", strings.NewReader(fmt.Sprintf(`{"username":"%s","password":"%s"}`, user, pass)))
	req.Header.Set("X-Requested-With", "fetch")
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	a.srv.ServeHTTP(w, req)
	if w.Code != 200 {
		t.Fatalf("测试登录未完成 %d", w.Code)
	}
	if err := a.pool.QueryRow(context.Background(), "SELECT access_revision::text FROM app_user WHERE id=$1", a.user).Scan(&a.access); err != nil {
		t.Fatal(err)
	}
	for _, cookie := range w.Result().Cookies() {
		if cookie.Name == api.SessionCookieName {
			a.cookie = cookie
			return
		}
	}
	t.Fatal("测试登录没有会话")
}

func (a agentClient) request(method, path, body string) *httptest.ResponseRecorder {
	return a.requestContext(context.Background(), method, path, body)
}

func (a agentClient) requestContext(ctx context.Context, method, path, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequestWithContext(ctx, method, path, strings.NewReader(body))
	a.authorize(req)
	w := httptest.NewRecorder()
	a.srv.ServeHTTP(w, req)
	return w
}

func (a agentClient) authorize(req *http.Request) {
	req.AddCookie(a.cookie)
	req.Header.Set("X-Requested-With", "fetch")
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Plan-Page", a.page.String())
	req.Header.Set("X-Agent-User", a.user.String())
	req.Header.Set("X-Agent-Home", a.home.String())
	req.Header.Set("X-Agent-Access", a.access)
	req.Header.Set("X-Agent-Revision", strconv.Itoa(a.revision))
}

func (a *agentClient) call(t *testing.T, method, path, body string, expected int) string {
	t.Helper()
	res := a.request(method, path, body)
	if res.Code != expected {
		t.Fatalf("%s %s got %d (want %d): %s", method, path, res.Code, expected, res.Body.String())
	}
	var rev struct {
		Revision *int `json:"revision"`
	}
	if expected == 200 && json.Unmarshal(res.Body.Bytes(), &rev) == nil && rev.Revision != nil {
		a.revision = *rev.Revision
	}
	return res.Body.String()
}

func TestAgentExplicitAccess(t *testing.T) {
	off := agentSetup(t, "stable")
	off.call(t, "GET", "/api/agent", "", 404)
	a := agentSetup(t, "latest")
	item := uuid.New()
	if _, err := a.pool.Exec(context.Background(), "INSERT INTO item (id,type_key,name,household_id,x,y) VALUES($1,'sofa','窗边沙发',$2,123.25,456)", item, a.home); err != nil {
		t.Fatal(err)
	}
	if s := a.call(t, "GET", "/api/agent", "", 200); strings.Contains(s, "窗边沙发") || strings.Contains(s, `"x":`) {
		t.Fatal("默认不读取清单")
	}
	old := a
	grants := `{"enabled":true,"inventory":true,"memory":true}`
	if s := a.call(t, "PUT", "/api/agent/tools", grants, 200); !strings.Contains(s, "窗边沙发") ||
		!strings.Contains(s, `"x":123.25`) || !strings.Contains(s, `"y":456`) {
		t.Fatalf("缺少普通家具：%s", s)
	}
	old.call(t, "PUT", "/api/agent/tools", grants, 409)
	path := fmt.Sprintf("/api/agent/memory/%s", item)
	a.call(t, "PUT", path, `{"note":"春天清洁布套"}`, 200)
	a.call(t, "PUT", "/api/agent/memory/00000000-0000-4000-8000-000000000301", `{"note":"别家沙发"}`, 404)
	b := a
	b.home = uuid.New()
	b.call(t, "GET", "/api/agent", "", 403)
	if s := a.call(t, "GET", "/api/agent", "", 200); !strings.Contains(s, "春天清洁布套") {
		t.Fatal("记忆未保留")
	}
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"inventory":true}`, 200)
	if s := a.call(t, "PUT", "/api/agent/tools", grants, 200); strings.Contains(s, "春天清洁布套") {
		t.Fatal("关闭记忆后不应恢复原备注")
	}
}
