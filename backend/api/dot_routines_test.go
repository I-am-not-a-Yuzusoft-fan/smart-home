package api_test

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api"
	"github.com/google/uuid"
)

const schedules = "/api/agent/dot/routines"
const dotRoutineGrant = `{"enabled":true,"dot":true,"inventory":true,"learn":true}`

func routineBodies(item uuid.UUID) (string, func(string) string) {
	draft := fmt.Sprintf(`"draft":{"title":"回家","repeat":"daily","actions":[{"minute":1020,"itemId":%q,"on":true}]}`, item)
	return `{"op":"preview",` + draft + `}`, func(token string) string { return `{"op":"publish","token":"` + token + `",` + draft + `}` }
}
func routineDue(t *testing.T, a agentClient) {
	t.Helper()
	a.fixture(t, `UPDATE agent_profile p SET tools=jsonb_set(jsonb_set(tools,'{dotRoutines,0,start}',to_jsonb(to_char(now() AT TIME ZONE h.time_zone,'YYYY-MM-DD'))),
	'{dotRoutines,0,actions,0,minute}',to_jsonb((EXTRACT(HOUR FROM now() AT TIME ZONE h.time_zone)*60+EXTRACT(MINUTE FROM now() AT TIME ZONE h.time_zone))::int))
	FROM household h WHERE h.id=p.household_id AND p.owner_id=$1`, a.user)
}

func TestDotScheduleIsolatedPublication(t *testing.T) {
	a, b := agentSetup(t, "latest"), agentSetup(t, "latest")
	id := a.lamp(t)
	preview, publish := routineBodies(id)
	a.call(t, "POST", schedules, preview, 403)
	a.call(t, "PUT", "/api/agent/tools", dotRoutineGrant, 200)
	b.call(t, "PUT", "/api/agent/tools", dotRoutineGrant, 200)
	b.call(t, "POST", schedules, preview, 400)
	a.call(t, "POST", schedules, strings.Replace(preview, "1020", "1440", 1), 400)
	a.call(t, "POST", schedules, strings.Replace(preview, `"on":true`, `"other":true`, 1), 400)
	ticket := dotToken(t, a.call(t, "POST", schedules, preview, 200))
	if strings.Contains(a.call(t, "GET", "/api/agent", "", 200), "回家") {
		t.Fatal("proposal published without consent")
	}
	a.call(t, "POST", schedules, strings.Replace(publish(ticket), "1020", "1120", 1), 409)
	a.call(t, "POST", schedules, publish(ticket), 200)
	a.call(t, "POST", schedules, publish(ticket), 400)
	if strings.Contains(b.call(t, "GET", "/api/agent", "", 200), "回家") {
		t.Fatal("cross-household routine")
	}
	a.call(t, "POST", schedules, preview, 400)
	a.call(t, "PUT", "/api/agent/tools", dotRoutineGrant, 200)
	routineDue(t, a)
	if err := a.server.RunDotSchedules(context.Background()); err != nil {
		t.Fatal(err)
	}
	if s := a.call(t, "GET", "/api/agent", "", 200); !strings.Contains(s, `"paused":true`) || !strings.Contains(s, `"on":false`) {
		t.Fatal(s)
	}
	a.call(t, "DELETE", "/api/agent", "", 200)
	a.call(t, "PUT", "/api/agent/tools", dotRoutineGrant, 200)
	if strings.Contains(a.call(t, "GET", "/api/agent", "", 200), "回家") {
		t.Fatal("forget retained schedule")
	}
}
func TestDotScheduledWorker(t *testing.T) {
	for _, change := range []string{"parallel", "moved", "bound", "revoked", "inactive"} {
		t.Run(change, func(t *testing.T) {
			a := agentSetup(t, "latest")
			id := a.lamp(t)
			a.call(t, "PUT", "/api/agent/tools", dotRoutineGrant, 200)
			preview, publish := routineBodies(id)
			a.call(t, "POST", schedules, publish(dotToken(t, a.call(t, "POST", schedules, preview, 200))), 200)
			routineDue(t, a)
			switch change {
			case "moved":
				a.fixture(t, `UPDATE item SET name='另一盏灯' WHERE id=$1`, id)
			case "bound":
				a.fixture(t, `UPDATE item SET attrs='{"binding":{}}'::jsonb WHERE id=$1`, id)
			case "revoked":
				a.fixture(t, `UPDATE agent_profile SET tools=tools-'schedule' WHERE owner_id=$1`, a.user)
			case "inactive":
				t.Setenv("RELEASE_CHANNEL", "stable")
			}
			// A published schedule must not need a logged-in browser.
			a.fixture(t, `DELETE FROM login_session WHERE user_id=$1`, a.user)
			results := make(chan error, 8)
			for range 8 {
				go func() { results <- a.server.RunDotSchedules(context.Background()) }()
			}
			for range 8 {
				if err := <-results; err != nil {
					t.Fatal(err)
				}
			}
			var count int
			var status string
			err := a.pool.QueryRow(context.Background(), `SELECT coalesce(tools#>>'{dotRoutines,0,status}',''),(SELECT count(*) FROM command_log WHERE item_id=$2 AND source='automation' AND status='ok') FROM agent_profile WHERE owner_id=$1`, a.user, id).Scan(&status, &count)
			if err != nil {
				t.Fatal(err)
			}
			if change == "parallel" && (status != "ok" || count != 1) || change != "parallel" && count != 0 || change == "moved" && status != "blocked" {
				t.Fatalf("status %q control count %d", status, count)
			}
		})
	}
}

func TestDotPrivateNoticesAndPlanning(t *testing.T) {
	a := agentSetup(t, "latest")
	id := a.lamp(t)
	a.withModel(t, func(body string) string {
		if strings.Contains(body, id.String()) || !strings.Contains(body, "schedulable") {
			t.Error("incorrect inventory projection")
		}
		return `{"tool":"routine","text":"按下午五点估计","routine":{"title":"下班回家","repeat":"weekdays","actions":[{"index":1,"minute":1020,"on":true}]}}`
	})
	a.call(t, "PUT", "/api/agent/tools", dotRoutineGrant, 200)
	const body = `{"provider":"openai","model":"gpt-4.1-mini","mode":"dot","prompt":"帮我配置一套5回家流程","consent":true,"inventory":true}`
	raw := a.call(t, "POST", infer, body, 200)
	if !strings.Contains(raw, id.String()) || !strings.Contains(raw, "weekdays") {
		t.Fatal(raw)
	}
	a.fixture(t, `UPDATE agent_profile SET learn_from=now()-interval '5 days' WHERE owner_id=$1`, a.user)
	a.fixture(t, `INSERT INTO command_log(request_id,item_id,household_id,capability_key,target,status,source,created_by,created_at)
	SELECT gen_random_uuid(),$1,$2,'on','true','ok','manual',$3,now()-n*interval '1 day' FROM generate_series(1,3)n`, id, a.home, a.user)
	if got := a.call(t, "GET", "/api/agent", "", 200); !strings.Contains(got, `"kind":"habit"`) {
		t.Fatal(got)
	}
	a.fixture(t, `UPDATE item SET name='微波炉' WHERE id=$1`, id)
	a.fixture(t, `UPDATE capability_state SET value='true' WHERE item_id=$1`, id)
	var view struct {
		Notices  []struct{ Kind string }
		Routines []any
	}
	if err := json.Unmarshal([]byte(a.call(t, "GET", "/api/agent", "", 200)), &view); err != nil || len(view.Notices) != 1 || view.Notices[0].Kind != "safety" || len(view.Routines) != 0 {
		t.Fatal(view, err)
	}
	preview, _ := routineBodies(id)
	a.call(t, "POST", schedules, preview, 400)
	if got := a.call(t, "GET", "/api/agent/tick", "", 200); !strings.Contains(got, `"due":1`) || strings.Contains(got, "微波炉") {
		t.Fatal(got)
	}
}
func TestDotPhysicalPublicationNeedsSeparateConsent(t *testing.T) {
	a := agentSetup(t, "latest")
	id := uuid.New()
	a.fixture(t, `INSERT INTO item(id,type_key,name,household_id,attrs) VALUES($1,'mijia_desk_lamp','测试台灯',$2,jsonb_build_object('binding',jsonb_build_object('deviceId',$1::uuid::text,'householdId',$2::uuid::text)))`, id, a.home)
	preview, publish := routineBodies(id)
	a.call(t, "PUT", "/api/agent/tools", dotRoutineGrant, 200)
	a.call(t, "POST", schedules, preview, 400)
	// Only metadata and the persisted opt-in are exercised. No device adapter call.
	a.server.ConfigureDeployment(api.DeploymentOptions{Demo: true, Channel: "latest", AllowCloudDevices: true})
	a.call(t, "POST", schedules, preview, 400)
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"inventory":true,"dot":true,"control":true,"physical":true}`, 200)
	token := dotToken(t, a.call(t, "POST", schedules, preview, 200))
	a.call(t, "POST", schedules, publish(token), 403)
	a.call(t, "POST", schedules, `{"confirmPhysical":true,`+publish(token)[1:], 200)
	got := a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"inventory":true,"dot":true,"schedule":true}`, 200)
	if !strings.Contains(got, `"paused":true`) || strings.Contains(got, "deviceId") {
		t.Fatal("schedule must be paused without leaking binding info")
	}
}
func TestDotRoutineHomecoming(t *testing.T) {
	a := agentSetup(t, "latest")
	lamp, window, humidifier := a.lamp(t), uuid.New(), uuid.New()
	a.fixture(t, `INSERT INTO item (id,type_key,name,household_id) VALUES($1,'smart_window','电动窗',$3),($2,'humidifier','卧室加湿器',$3)`, window, humidifier, a.home)
	a.fixture(t, `INSERT INTO capability_state(item_id,capability_key,value,source,updated_at) VALUES($1,'position','0','manual',now()),($2,'on','false','manual',now())`, window, humidifier)
	a.call(t, "PUT", "/api/agent/tools", dotRoutineGrant, 200)
	draft := fmt.Sprintf(`"draft":{"title":"到家流程","repeat":"daily","actions":[{"itemId":%q,"minute":1020,"on":true},{"itemId":%q,"minute":1020,"on":true},{"itemId":%q,"minute":1020,"on":true}]}`, lamp, window, humidifier)
	ticket := dotToken(t, a.call(t, "POST", schedules, `{"op":"preview",`+draft+`}`, 200))
	a.call(t, "POST", schedules, `{"op":"publish","token":"`+ticket+`",`+draft+`}`, 200)
	routineDue(t, a)
	a.fixture(t, `UPDATE agent_profile SET tools=jsonb_set(jsonb_set(tools,'{dotRoutines,0,actions,1,minute}',tools#>'{dotRoutines,0,actions,0,minute}'),'{dotRoutines,0,actions,2,minute}',tools#>'{dotRoutines,0,actions,0,minute}') WHERE owner_id=$1`, a.user)
	for range 2 {
		if err := a.server.RunDotSchedules(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	var ok int
	err := a.pool.QueryRow(context.Background(), `SELECT count(*) FROM command_log WHERE household_id=$1 AND source='automation' AND status='ok'
	AND ((item_id IN ($2,$3) AND capability_key='on' AND target='true') OR (item_id=$4 AND capability_key='position' AND target='100'))`, a.home, lamp, humidifier, window).Scan(&ok)
	if err != nil || ok != 3 {
		t.Fatalf("expected one command per step, got %d: %v %s", ok, err, a.call(t, "GET", "/api/agent", "", 200))
	}
}
func TestDotSceneListForPublisherOnly(t *testing.T) {
	a, b := agentSetup(t, "latest"), agentSetup(t, "latest")
	second := a
	second.user = uuid.New()
	second.login(t, "admin")
	member := a
	member.user = uuid.New()
	member.login(t, "member")
	id := a.lamp(t)
	a.call(t, "GET", schedules, "", 403)
	for _, who := range []*agentClient{&a, &b, &second, &member} {
		who.call(t, "PUT", "/api/agent/tools", dotRoutineGrant, 200)
	}
	preview, publish := routineBodies(id)
	a.call(t, "POST", schedules, publish(dotToken(t, a.call(t, "POST", schedules, preview, 200))), 200)
	for _, who := range []agentClient{b, second} {
		if strings.Contains(who.call(t, "GET", "/api/agent/tick", "", 200), "scheduled") {
			t.Fatal("a profile without tasks must keep the original tick contract")
		}
		if strings.Contains(who.call(t, "GET", schedules, "", 200), "回家") {
			t.Fatal("cross-account routine")
		}
	}
	member.call(t, "GET", schedules, "", 403)
	if tick := a.call(t, "GET", "/api/agent/tick", "", 200); !strings.Contains(tick, `"scheduled":true`) || strings.Contains(tick, "回家") {
		t.Fatal("tick should only expose the presence of tasks")
	}
	got := a.call(t, "GET", schedules, "", 200)
	if !strings.Contains(got, "回家") || strings.Contains(got, `"memo"`) || strings.Contains(got, `"entries"`) || strings.Contains(got, `"tools"`) {
		t.Fatal("unexpected scene response", got)
	}
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true}`, 200)
	a.call(t, "GET", schedules, "", 403)
}

func TestDotScheduleRequiresReviewAfterReleasePause(t *testing.T) {
	a := agentSetup(t, "latest")
	id := a.lamp(t)
	grant := `{"enabled":true,"dot":true,"inventory":true,"schedule":true}`
	a.call(t, "PUT", "/api/agent/tools", grant, 200)
	preview, publish := routineBodies(id)
	a.call(t, "POST", schedules, publish(dotToken(t, a.call(t, "POST", schedules, preview, 200))), 200)
	// Reproduce 0019's release fence without changing any other home's guard.
	a.fixture(t, `UPDATE agent_profile SET revision=revision+1,tools=jsonb_set(tools,'{enabled}','false'),learn_from=NULL,pending_id=NULL,pending_until=NULL,pending_digest=NULL WHERE owner_id=$1`, a.user)
	a.call(t, "GET", "/api/agent", "", 200)
	a.call(t, "PUT", "/api/agent/tools", grant, 200)
	routineDue(t, a)
	if err := a.server.RunDotSchedules(t.Context()); err != nil {
		t.Fatal(err)
	}
	status := a.call(t, "GET", schedules, "", 200)
	if !strings.Contains(status, `"paused":true`) || strings.Contains(status, `"status":"ok"`) {
		t.Fatal("重新开启工具时，旧任务未经确认就恢复了")
	}
}
