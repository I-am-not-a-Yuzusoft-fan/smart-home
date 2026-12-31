package api_test

import (
	"context"
	"strings"
	"testing"

	"github.com/google/uuid"
)

func TestAgentChannelSwitchPausesLearning(t *testing.T) {
	a := agentSetup(t, "latest")
	id := a.lamp(t)
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"inventory":true,"memory":true,"learn":true,"reminders":true}`, 200)
	a.call(t, "PUT", "/api/agent/memory/"+id.String(), `{"note":"保留备注","minute":480}`, 200)
	ctx := context.Background()
	tx, err := a.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	// Never switch a configured deployment in this integration test.
	var active, others bool
	if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM deployment_guard),EXISTS(SELECT FROM agent_profile WHERE owner_id<>$1)`, a.user).Scan(&active, &others); err != nil {
		t.Fatal(err)
	}
	if active || others {
		t.Skip("需要独立空白部署测试库")
	}
	group := uuid.NewString()
	if _, err = tx.Exec(ctx, `INSERT INTO deployment_guard(singleton,group_id,active_channel) VALUES(true,$1,'latest')`, group); err != nil {
		t.Fatal(err)
	}
	if _, err = tx.Exec(ctx, `UPDATE agent_profile SET pending_id=gen_random_uuid(),pending_until=now()+interval '1 minute' WHERE owner_id=$1`, a.user); err != nil {
		t.Fatal(err)
	}
	for _, channel := range []string{"paused", "stable", "paused", "latest"} {
		if _, err = tx.Exec(ctx, "UPDATE deployment_guard SET active_channel=$1", channel); err != nil {
			t.Fatal(err)
		}
		if channel == "stable" {
			a.serve(t, "stable")
			a.call(t, "GET", "/api/agent", "", 404)
			a.call(t, "POST", "/api/items/"+id.String()+"/commands",
				`{"capabilityKey":"on","value":true,"requestId":"`+uuid.NewString()+`"}`, 202)
			// Two additional days, using the actual successful blue command as the fixture.
			tag, err := tx.Exec(ctx, `INSERT INTO command_log (request_id,household_id,item_id,capability_key,target,status,source,created_by,created_at)
			    SELECT gen_random_uuid(),household_id,item_id,capability_key,target,status,source,created_by,created_at-interval '1 day'*d
			    FROM command_log CROSS JOIN generate_series(1,2) d
			    WHERE item_id=$1 AND source='manual' AND status='ok' AND created_by=$2`, id, a.user)
			if err != nil || tag.RowsAffected() != 2 {
				t.Fatalf("稳定版手动指令缺失 %v", err)
			}
		}
		var ok bool
		err = tx.QueryRow(ctx, `SELECT p.tools @> '{"enabled":false,"learn":true}' AND p.learn_from IS NULL
            AND p.pending_id IS NULL AND p.pending_until IS NULL AND p.revision=$2
            AND m.note='保留备注' AND m.remind_minute=480
            FROM agent_profile p JOIN agent_memo m USING (owner_id,household_id) WHERE owner_id=$1`, a.user, a.revision+1).Scan(&ok)
		if err != nil || !ok {
			t.Fatalf("切换到 %s 时未保留提醒或未暂停学习 %v", channel, err)
		}
	}
	if _, err := tx.Exec(ctx, "DELETE FROM deployment_guard WHERE group_id=$1", group); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	a.serve(t, "latest")
	s := a.call(t, "GET", "/api/agent", "", 200)
	if strings.Contains(s, "保留备注") || !strings.Contains(s, `"enabled":false`) {
		t.Fatal("切回最新版不可自动启用")
	}
	s = a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"inventory":true,"memory":true,"learn":true,"reminders":true}`, 200)
	if !strings.Contains(s, "保留备注") || strings.Contains(s, `"habit":`) {
		t.Fatal("重新启用须保留备注且不学习稳定版操作")
	}
}

func TestAgentMoveRevokesLightTarget(t *testing.T) {
	a := agentSetup(t, "latest")
	id := a.lamp(t)
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"inventory":true,"memory":true,"reminders":true,"lights":true}`, 200)
	path := "/api/agent/memory/" + id.String()
	a.call(t, "PUT", path, `{"note":"晚间照明","minute":1290,"target":true}`, 200)
	a.fixture(t, "UPDATE item SET room_hash='changed-room' WHERE id=$1", id)
	a.call(t, "PUT", path, `{"minute":1290,"target":true}`, 409)
	body := a.call(t, "GET", "/api/agent", "", 200)
	if !strings.Contains(body, "晚间照明") || strings.Contains(body, `"target":true`) {
		t.Fatal("移至其他房间后必须重新选择灯光目标")
	}
}
