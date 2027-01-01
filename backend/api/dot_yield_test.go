package api_test

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api"
	"github.com/google/uuid"
)

const dotSwitchPath = "/api/agent/dot/switch"

type attempt struct {
	agentClient
	item  uuid.UUID
	retry string
}

func blockedLamp(t *testing.T, reason string) attempt {
	t.Helper()
	a := agentSetup(t, "latest")
	item := a.lamp(t)
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"inventory":true,"control":true,"dot":true}`, 200)
	preview, publish := routineBodies(item)
	a.call(t, "POST", schedules, publish(dotToken(t, a.call(t, "POST", schedules, preview, 200))), 200)
	routineDue(t, a)
	a.fixture(t, `INSERT INTO control_guard(item_id,capability_key,manual_at,manual_owner)
        VALUES($1,'on',now()-interval '3 minutes',$2)`, item, a.user)
	switch reason {
	case "other":
		member := a
		member.user = uuid.New()
		member.login(t, "member")
		a.fixture(t, `UPDATE control_guard SET manual_owner=$2 WHERE item_id=$1`, item, member.user)
	case "unowned":
		a.fixture(t, `UPDATE control_guard SET manual_owner=NULL WHERE item_id=$1`, item)
	case "hold":
		a.fixture(t, `UPDATE control_guard SET hold_until=now()+interval '5 minutes',hold_owner=$2 WHERE item_id=$1`, item, a.user)
	case "unknown":
		a.fixture(t, `UPDATE capability_state SET source='timeout' WHERE item_id=$1`, item)
	}
	for range 2 {
		if err := a.server.RunDotSchedules(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	var dashboard struct {
		Routines []struct {
			ID, LastDate, Status string
			Block                *struct{ Code, RetryBefore string }
		}
	}
	raw := a.call(t, "GET", "/api/agent", "", 200)
	if err := json.Unmarshal([]byte(raw), &dashboard); err != nil || len(dashboard.Routines) != 1 {
		t.Fatal("missing schedule")
	}
	r := dashboard.Routines[0]
	if r.Status != "blocked" || r.Block == nil || (reason == "self") != (r.Block.Code == "manual_yield" && r.Block.RetryBefore != "") {
		t.Fatalf("expected %s rejection, got status=%s evidence=%+v", reason, r.Status, r.Block)
	}
	return attempt{a, item, fmt.Sprintf(`{"itemId":"%s","on":true,"retry":{"id":"%s","date":"%s","step":0}}`, item, r.ID, r.LastDate)}
}

func (a attempt) confirmed(t *testing.T) string {
	t.Helper()
	preview := a.call(t, "POST", dotSwitchPath, a.retry, 200)
	if !strings.Contains(preview, `"retry":{`) {
		t.Fatal("missing confirmation context")
	}
	return `{"token":"` + dotToken(t, preview) + `",` + a.retry[1:]
}

func (a attempt) check(t *testing.T, ok int) {
	t.Helper()
	var successful int
	var state bool
	err := a.pool.QueryRow(context.Background(), `SELECT value::boolean,(SELECT count(*) FROM command_log WHERE item_id=$1 AND status='ok' AND source='automation') FROM capability_state WHERE item_id=$1 AND capability_key='on'`, a.item).Scan(&state, &successful)
	if err != nil || state != (ok == 1) || successful != ok {
		t.Fatalf("lamp=%t successes=%d want %d err=%v", state, successful, ok, err)
	}
}
func TestDotYieldConfirmation(t *testing.T) {
	a := blockedLamp(t, "self")
	confirm := a.confirmed(t)
	a.check(t, 0)
	var wg sync.WaitGroup
	status := make(chan int, 6)
	for range 6 {
		wg.Add(1)
		go func() { defer wg.Done(); status <- a.request("POST", dotSwitchPath, confirm).Code }()
	}
	wg.Wait()
	close(status)
	count := 0
	for code := range status {
		if code == 200 {
			count++
		} else if code != 409 {
			t.Errorf("unexpected conflict response %d", code)
		}
	}
	if count != 1 {
		t.Fatalf("confirmed %d times", count)
	}
	if err := a.server.RunDotSchedules(context.Background()); err != nil {
		t.Fatal(err)
	}
	a.check(t, 1)
	raw := a.call(t, "GET", schedules, "", 200)
	if !strings.Contains(raw, `"status":"ok"`) || !strings.Contains(raw, `"completed":1`) || strings.Contains(raw, `"block":`) {
		t.Fatal("wrong progress after confirmation", raw)
	}
}

func TestDotYieldIsolation(t *testing.T) {
	for _, reason := range []string{"other", "unowned", "hold", "unknown"} {
		t.Run(reason, func(t *testing.T) {
			a := blockedLamp(t, reason)
			a.call(t, "POST", dotSwitchPath, a.retry, 409)
			a.check(t, 0)
		})
	}
	for _, change := range []string{"new manual", "new hold", "rename", "date", "step", "withdraw", "cancel", "expired", "stale ticket", "remove context", "next due", "foreign"} {
		t.Run(change, func(t *testing.T) {
			a := blockedLamp(t, "self")
			confirm := a.confirmed(t)
			switch change {
			case "new manual":
				a.fixture(t, `UPDATE control_guard SET manual_at=now() WHERE item_id=$1`, a.item)
			case "new hold":
				a.fixture(t, `UPDATE control_guard SET hold_until=now()+interval '1 minute' WHERE item_id=$1`, a.item)
			case "rename":
				a.fixture(t, `UPDATE item SET name='新灯' WHERE id=$1`, a.item)
			case "date":
				confirm = strings.Replace(confirm, `"date":"`, `"date":"invalid`, 1)
			case "step":
				confirm = strings.Replace(confirm, `"step":0`, `"step":1`, 1)
			case "withdraw":
				a.fixture(t, `UPDATE agent_profile SET tools=jsonb_set(tools,'{dotRoutines,0,paused}','true') WHERE owner_id=$1`, a.user)
			case "cancel":
				a.call(t, "DELETE", "/api/agent/preview", `{"token":"`+dotToken(t, confirm)+`"}`, 200)
			case "expired":
				a.fixture(t, `UPDATE agent_profile SET tools=jsonb_set(tools,'{dotRoutines,0,block,retryBefore}','"2020-01-01T00:00:00Z"') WHERE owner_id=$1`, a.user)
			case "stale ticket":
				a.fixture(t, `UPDATE agent_profile SET pending_until=now()-interval '1 minute' WHERE owner_id=$1`, a.user)
			case "remove context":
				confirm = strings.Split(confirm, `,"retry":`)[0] + "}"
			case "next due":
				a.fixture(t, `UPDATE agent_profile SET tools=jsonb_set(tools,'{dotRoutines,0,lastSlot}','-1') WHERE owner_id=$1`, a.user)
			case "foreign":
				b := blockedLamp(t, "self")
				b.call(t, "POST", dotSwitchPath, confirm, 404)
				b.check(t, 0)
				a.check(t, 0)
				return
			}
			a.call(t, "POST", dotSwitchPath, confirm, 409)
			a.check(t, 0)
		})
	}
}

func TestDotYieldRecheckAtDispatch(t *testing.T) {
	for _, change := range []string{"revoke", "manual", "missing"} {
		t.Run(change, func(t *testing.T) {
			a := blockedLamp(t, "self")
			confirm := a.confirmed(t)
			held := false
			a.wrapCommands = func(h api.CommandHandler) api.CommandHandler {
				return heldAgentCommand{h, func() {
					held = true
					switch change {
					case "revoke":
						a.call(t, "DELETE", "/api/agent", "", 200)
					case "manual":
						a.fixture(t, `UPDATE control_guard SET manual_at=now() WHERE item_id=$1`, a.item)
					case "missing":
						a.fixture(t, `DELETE FROM control_guard WHERE item_id=$1`, a.item)
					}
				}}
			}
			a.serve(t, "latest")
			a.call(t, "POST", dotSwitchPath, confirm, 409)
			if !held {
				t.Fatal("did not reach dispatch queue")
			}
			a.check(t, 0)
		})
	}
}
