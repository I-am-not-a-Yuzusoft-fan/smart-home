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

func dotToken(t *testing.T, raw string) string {
	t.Helper()
	var v struct{ Token string }
	if json.Unmarshal([]byte(raw), &v) != nil || v.Token == "" {
		t.Fatal("missing preview token", raw)
	}
	return v.Token
}

func TestAgentDotConsentAndSwitch(t *testing.T) {
	a, b := agentSetup(t, "latest"), agentSetup(t, "latest")
	id, other := a.lamp(t), b.lamp(t)
	const grant = `{"enabled":true,"dot":true,"inventory":true,"memory":true,"reminders":true,"control":true}`
	const journal = "/api/agent/dot"
	const tools = "/api/agent/tools"
	const note = `{"op":"add","text":"换滤芯","minute":0}`
	a.call(t, "POST", journal, note, 403)
	a.call(t, "PUT", tools, `{"enabled":true,"control":true}`, 400)
	a.call(t, "PUT", tools, grant, 200)
	b.call(t, "PUT", tools, grant, 200)
	a.call(t, "POST", journal, note, 200)
	a.call(t, "POST", journal, note, 400)
	if x := b.call(t, "GET", "/api/agent", "", 200); strings.Contains(x, "换滤芯") {
		t.Fatal("cross household note")
	}
	if x := a.call(t, "GET", "/api/agent/tick", "", 200); !strings.Contains(x, `"due":1`) {
		t.Fatal(x)
	}
	var view struct {
		Entries []struct {
			ID  string
			Due bool
		}
	}
	s := a.call(t, "GET", "/api/agent", "", 200)
	if json.Unmarshal([]byte(s), &view) != nil || len(view.Entries) != 1 || !view.Entries[0].Due {
		t.Fatal(s)
	}
	a.call(t, "POST", journal, fmt.Sprintf(`{"op":"done","id":"%s"}`, view.Entries[0].ID), 200)
	if x := a.call(t, "GET", "/api/agent/tick", "", 200); !strings.Contains(x, `"due":0`) {
		t.Fatal(x)
	}
	const path = journal + "/switch"
	req := fmt.Sprintf(`{"itemId":"%s","on":true}`, id)
	a.call(t, "POST", path, strings.Replace(req, id.String(), other.String(), 1), 404)
	token := dotToken(t, a.call(t, "POST", path, req, 200))
	confirm := `{"token":"` + token + `",` + req[1:]
	a.call(t, "PUT", tools, `{"enabled":true,"inventory":true,"memory":true,"dot":true}`, 200)
	a.call(t, "POST", path, confirm, 403)
	a.call(t, "PUT", tools, grant, 200)
	a.call(t, "POST", path, confirm, 409)
	token = dotToken(t, a.call(t, "POST", path, req, 200))
	confirm = `{"token":"` + token + `",` + req[1:]
	a.call(t, "POST", path, confirm, 200)
	a.call(t, "POST", path, confirm, 400)
	if x := a.call(t, "GET", "/api/agent", "", 200); strings.Contains(x, "换滤芯") {
		t.Fatal("revoked reminder returned")
	}
}

func TestAgentSceneImport(t *testing.T) {
	a := agentSetup(t, "latest")
	const tools = "/api/agent/tools"
	const prev = "/api/agent/plan/preview"
	const body = `{"automatic":true,"version":1,"walls":[{"ax":0,"ay":0,"bx":400,"by":0,"thickness":10},{"ax":0,"ay":300,"bx":400,"by":300,"thickness":10},{"ax":0,"ay":0,"bx":0,"by":300,"thickness":10},{"ax":400,"ay":0,"bx":400,"by":300,"thickness":10}],"items":[{"name":"沙发","typeKey":"sofa","x":-4,"y":60,"roomName":"客厅"},{"name":"帘","typeKey":"curtain","x":220,"y":5}]}`
	a.call(t, "GET", "/api/plan", "", 200)
	a.call(t, "PUT", tools, `{"enabled":true,"trace":true}`, 200)
	a.call(t, "POST", prev, body, 403)
	a.call(t, "PUT", tools, `{"enabled":true,"trace":true,"import":true}`, 200)
	a.call(t, "POST", prev, strings.Replace(body, `"x":-4`, `"binding":{},"x":1`, 1), 400)
	a.call(t, "POST", prev, strings.Replace(body, `"x":-4,`, "", 1), 400)
	a.call(t, "POST", prev, strings.Replace(body, `"y":60`, `"y":null`, 1), 400)
	a.call(t, "POST", prev, strings.Replace(body, `"x":-4`, `"x":-1234`, 1), 400)
	res := a.call(t, "POST", prev, body, 200)
	if strings.Count(res, `"fixed":true`) != 2 {
		t.Fatal(res)
	}
	write := `{"token":"` + dotToken(t, res) + `",` + body[1:]
	a.call(t, "POST", "/api/agent/plan", strings.Replace(write, "沙发", "改动", 1), 409)
	a.call(t, "POST", "/api/agent/plan", write, 200)
	check := func(want int) {
		t.Helper()
		var count, mounted int
		if err := a.pool.QueryRow(context.Background(), `SELECT count(*),count(i.wall_id) FROM item i JOIN room_name r ON r.household_id=i.household_id AND r.polygon_hash=i.room_hash WHERE i.household_id=$1 AND r.name='客厅' AND NOT(i.attrs?'binding')`, a.home).Scan(&count, &mounted); err != nil || count != want || mounted != min(1, want) {
			t.Fatal(err, count, mounted)
		}
	}
	check(2)
	more := `{"version":2,"append":true,"items":[{"typeKey":"desk_lamp","name":"灯","x":33,"y":55}]}`
	token := dotToken(t, a.call(t, "POST", prev, more, 200))
	a.call(t, "POST", "/api/agent/plan", `{"token":"`+token+`",`+more[1:], 200)
	check(3)
	a.call(t, "POST", prev, more, 400)
	a.call(t, "POST", "/api/plan/history", `{"action":"undo"}`, 204)
	check(2)
	a.call(t, "POST", "/api/plan/history", `{"action":"undo"}`, 204)
	check(0)
}

const dotGrant = `{"enabled":true,"dot":true,"inventory":true,"memory":true,"reminders":true,"control":true}`
const dotPath = "/api/agent/dot"

func TestAgentDotJournalBoundaries(t *testing.T) {
	a := agentSetup(t, "latest")
	a.call(t, "PUT", "/api/agent/tools", dotGrant, 200)
	a.call(t, "PUT", "/api/agent/tools", `{"dotEntries":[]}`, 400)
	for _, raw := range []string{
		`{"op":"add","text":" "}`,
		`{"op":"add","text":"a\nb"}`,
		`{"op":"add","text":"a","minute":-1}`,
		`{"op":"add","text":"a","minute":1440}`,
		`{"op":"add","text":"a","minute":62,"date":"2050-02-30"}`,
		`{"op":"add","text":"a","minute":61,"date":"1997-01-01"}`,
		`{"op":"add","text":"a","minute":61,"date":"9999-01-01"}`,
		`{"op":"add","text":"a","minute":61,"on":true}`,
		`{"op":"add","text":"` + strings.Repeat("测", 161) + `"}`,
	} {
		a.call(t, "POST", dotPath, raw, 400)
	}
	a.call(t, "POST", dotPath, `{"op":"add","text":"`+strings.Repeat("测", 160)+`","minute":1439}`, 200)
	for i := 1; i < 64; i++ {
		a.call(t, "POST", dotPath, fmt.Sprintf(`{"op":"add","text":"%d"}`, i), 200)
	}
	a.call(t, "POST", dotPath, `{"op":"add","text":"65"}`, 400)
	a.serve(t, "latest")
	if strings.Count(a.call(t, "GET", "/api/agent", "", 200), `"text":`) != 64 {
		t.Fatal("journal did not survive restart")
	}
	a.call(t, "DELETE", "/api/agent", "", 200)
	if strings.Contains(a.call(t, "GET", "/api/agent", "", 200), `"text":`) {
		t.Fatal("deleted journal leaked")
	}
}

// The two chat roles may look at the same dashboard. No new read path may
// expose one member's journal to a co-resident or a second household.
func TestDotSharedMemoryScope(t *testing.T) {
	owner := agentSetup(t, "latest")
	member := owner
	member.user = uuid.New()
	member.login(t, "member")
	second, third := agentSetup(t, "latest"), agentSetup(t, "latest")
	people := []*agentClient{&owner, &member, &second, &third}
	for index, p := range people {
		p.call(t, "PUT", "/api/agent/tools", dotGrant, 200)
		p.call(t, "POST", dotPath, fmt.Sprintf(`{"op":"add","text":"个人记录-%d"}`, index), 200)
	}
	for index, p := range people {
		data := p.call(t, "GET", "/api/agent", "", 200)
		if strings.Count(data, "个人记录-") != 1 || !strings.Contains(data, fmt.Sprintf("个人记录-%d", index)) {
			t.Fatal("personal record crossed a user or household boundary", index)
		}
	}
	owner.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"inventory":true,"dot":true}`, 200)
	owner.call(t, "PUT", "/api/agent/tools", dotGrant, 200)
	if strings.Contains(owner.call(t, "GET", "/api/agent", "", 200), "个人记录-") || !strings.Contains(member.call(t, "GET", "/api/agent", "", 200), "个人记录-1") {
		t.Fatal("revocation restored old records or affected another user")
	}
}

func TestAgentDotRevokedInQueue(t *testing.T) {
	a := agentSetup(t, "latest")
	id := a.lamp(t)
	a.call(t, "PUT", "/api/agent/tools", dotGrant, 200)
	path := dotPath + "/switch"
	body := fmt.Sprintf(`{"itemId":"%s","on":true}`, id)
	token := dotToken(t, a.call(t, "POST", path, body, 200))
	revoked := false
	a.wrapCommands = func(h api.CommandHandler) api.CommandHandler {
		return heldAgentCommand{h, func() { a.call(t, "DELETE", "/api/agent", "", 200); revoked = true }}
	}
	a.serve(t, "latest")
	a.call(t, "POST", path, `{"token":"`+token+`",`+body[1:], 409)
	var count int
	if err := a.pool.QueryRow(context.Background(), "SELECT count(*) FROM command_log WHERE household_id=$1", a.home).Scan(&count); err != nil || count != 0 || !revoked {
		t.Fatal("revocation during dispatch", err, count)
	}
}

func TestAgentDotHoldOwnership(t *testing.T) {
	a := agentSetup(t, "latest")
	id := a.lamp(t)
	member := a
	member.user = uuid.New()
	member.login(t, "member")
	a.call(t, "PUT", "/api/agent/tools", dotGrant, 200)
	path := dotPath + "/switch"
	body := fmt.Sprintf(`{"itemId":"%s","on":true}`, id)
	act := func(want int) {
		t.Helper()
		token := dotToken(t, a.call(t, "POST", path, body, 200))
		a.call(t, "POST", path, `{"token":"`+token+`",`+body[1:], want)
	}
	a.fixture(t, `INSERT INTO control_guard(item_id,capability_key,manual_owner,manual_at) VALUES($1,'on',$2,now())`, id, member.user)
	act(409)
	a.fixture(t, `UPDATE control_guard SET manual_owner=$2,hold_owner=$2,hold_until=now()+interval '90 seconds' WHERE item_id=$1`, id, a.user)
	act(409)
	a.fixture(t, `UPDATE control_guard SET hold_owner=NULL,hold_until=NULL WHERE item_id=$1`, id)
	act(200)
}

func TestAgentDotFreshDeviceAndValue(t *testing.T) {
	a := agentSetup(t, "latest")
	id := uuid.New()
	a.fixture(t, "INSERT INTO item(id,type_key,name,household_id) VALUES($1,'desk_lamp','书灯',$2)", id, a.home)
	a.call(t, "PUT", "/api/agent/tools", dotGrant, 200)
	path := dotPath + "/switch"
	request := func(fields string) string { return fmt.Sprintf(`{"itemId":"%s",%s}`, id, fields) }
	preview := func(body string) string {
		return `{"token":"` + dotToken(t, a.call(t, "POST", path, body, 200)) + `",` + body[1:]
	}
	on := request(`"on":true`)
	a.call(t, "POST", path, preview(on), 200)
	a.call(t, "POST", path, on, 400)
	brightness := request(`"capability":"brightness","value":60`)
	for _, bad := range []string{`"capability":"brightness","value":110`, `"capability":"brightness","value":"60"`, `"capability":"brightness","value":60,"on":true`, `"capability":"on","value":true`, `"capability":"missing","value":5`} {
		a.call(t, "POST", path, request(bad), 400)
	}
	stale := preview(brightness)
	a.fixture(t, "INSERT INTO capability_state(item_id,capability_key,value,source,updated_at) VALUES($1,'brightness','30','manual',now())", id)
	a.call(t, "POST", path, stale, 409)
	ok := preview(brightness)
	a.call(t, "POST", path, strings.Replace(ok, `"value":60`, `"value":80`, 1), 409)
	a.call(t, "POST", path, ok, 200)
	var value int
	if err := a.pool.QueryRow(context.Background(), "SELECT value::int FROM capability_state WHERE item_id=$1 AND capability_key='brightness'", id).Scan(&value); err != nil || value != 60 {
		t.Fatalf("unexpected brightness %v (%v)", value, err)
	}
}
