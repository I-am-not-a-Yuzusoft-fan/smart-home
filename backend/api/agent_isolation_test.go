package api_test

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestAgentPrivateNotesAndRevocation(t *testing.T) {
	admin := agentSetup(t, "latest")
	id := admin.lamp(t)
	member := admin
	member.user = uuid.New()
	member.login(t, "member")
	const grants = `{"enabled":true,"inventory":true,"memory":true,"reminders":true,"lights":true}`
	const tools = "/api/agent/tools"
	path := "/api/agent/memory/" + id.String()
	admin.call(t, "PUT", tools, grants, 200)
	admin.call(t, "PUT", path, `{"note":"管理员备注"}`, 200)
	if s := member.call(t, "PUT", tools, grants, 200); strings.Contains(s, "管理员备注") {
		t.Fatal("同户管理员的备注不对成员开放")
	}
	member.call(t, "PUT", tools, `{"enabled":true,"trace":true}`, 403)
	member.call(t, "PUT", path, `{"minute":1,"target":true}`, 403) // unassigned light
	member.call(t, "PUT", path, `{"note":"本人提醒","minute":121}`, 200)
	if s := admin.call(t, "GET", "/api/agent", "", 200); strings.Contains(s, "本人提醒") {
		t.Fatal("管理员不得读取成员备注")
	}
	stale := member
	stale.cookie = admin.cookie
	stale.call(t, "GET", "/api/agent", "", 403)
	stale = member
	stale.access = "outdated"
	stale.call(t, "PUT", path, `{"note":"旧页面"}`, 403)

	// Restriction, leaving or a role change also revokes grants on blue.
	member.fixture(t, `UPDATE app_user SET access_policy='{"restricted":true,"grants":[]}',access_revision=access_revision+1 WHERE id=$1`, member.user)
	member.login(t, "member")
	member.call(t, "GET", "/api/agent", "", 403)
	member.fixture(t, `UPDATE app_user SET access_policy='{"restricted":false,"grants":[]}',access_revision=access_revision+1 WHERE id=$1`, member.user)
	member.login(t, "member")
	if s := member.call(t, "GET", "/api/agent", "", 200); member.revision != 0 || strings.Contains(s, "本人提醒") {
		t.Fatal("解除限制不自动恢复授权")
	}
	member.call(t, "PUT", tools, grants, 200)
	member.call(t, "PUT", path, `{"note":"离家后应清除"}`, 200)
	member.fixture(t, `UPDATE app_user SET household_id=NULL WHERE id=$1`, member.user)
	member.fixture(t, `UPDATE app_user SET household_id=$2 WHERE id=$1`, member.user, member.home)
	member.login(t, "member")
	member.call(t, "GET", "/api/agent", "", 200)
	if s := member.call(t, "PUT", tools, grants, 200); strings.Contains(s, "离家后应清除") {
		t.Fatal("离家后重新加入不能恢复旧记忆")
	}
	if s := admin.call(t, "GET", "/api/agent", "", 200); !strings.Contains(s, "管理员备注") {
		t.Fatal("退出和撤权不能误删同户其他人的个人记忆")
	}
}

func TestAgentBoundDeviceAndInvalidData(t *testing.T) {
	a := agentSetup(t, "latest")
	id := a.lamp(t)
	a.fixture(t, `UPDATE item SET attrs='{"binding":{"id":"private-id"}}' WHERE id=$1`, id)
	const tools = "/api/agent/tools"
	a.call(t, "PUT", tools, `{"enabled":true,"lights":true}`, 400)
	if s := a.call(t, "PUT", tools, `{"enabled":true,"inventory":true,"memory":true,"reminders":true,"lights":true}`, 200); strings.Contains(s, "private-id") || strings.Contains(s, `"lamp":true`) {
		t.Fatal("不可暴露绑定属性或提供执行入口")
	}
	path := "/api/agent/memory/" + id.String()
	a.call(t, "PUT", path, `{"minute":10,"target":true}`, 403)
	for _, invalid := range []string{`{"minute":1440}`, `{"minute":-1}`, `{"note":"a\nb"}`, `{"note":"` + strings.Repeat("长", 201) + `"}`, `{"note":"x","action":"on"}`, `{"note":"x"}{}`} {
		a.call(t, "PUT", path, invalid, 400)
	}
	a.call(t, "PUT", path, `{"note":"请在晚上关闭客厅灯"}`, 200)
	a.call(t, "POST", "/api/agent/preview", `{"itemId":"`+id.String()+`"}`, 403)
	var commands int
	if err := a.pool.QueryRow(context.Background(), "SELECT count(*) FROM command_log WHERE household_id=$1", a.home).Scan(&commands); err != nil || commands != 0 {
		t.Fatal("备注始终视作普通文本", err)
	}
}

func TestAgentThreeHouseholds(t *testing.T) {
	var actors [3]agentClient
	var items [3]uuid.UUID
	for j, zone := range []string{"Asia/Shanghai", "America/New_York", "Pacific/Auckland"} {
		a := agentSetup(t, "latest")
		a.fixture(t, "UPDATE household SET time_zone=$1 WHERE id=$2", zone, a.home)
		a.login(t, "admin")
		id := a.lamp(t)
		a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"inventory":true,"memory":true,"reminders":true}`, 200)
		var meta struct {
			Zone string
			Now  time.Time
		}
		if err := json.Unmarshal([]byte(a.call(t, "GET", "/api/agent", "", 200)), &meta); err != nil || meta.Zone != zone {
			t.Fatalf("家庭时区未同步 %v %s", err, meta.Zone)
		}
		note := fmt.Sprintf(`{"minute":%d,"note":"本户%d"}`, meta.Now.Hour()*60+meta.Now.Minute(), j)
		a.call(t, "PUT", "/api/agent/memory/"+id.String(), note, 200)
		actors[j], items[j] = a, id
	}
	for j, a := range actors {
		foreign := items[(j+1)%3].String()
		a.call(t, "PUT", "/api/agent/memory/"+foreign, `{"note":"跨户"}`, 404)
		a.call(t, "GET", "/api/agent/insights/"+foreign, "", 404)
		if body := a.call(t, "GET", "/api/agent", "", 200); strings.Contains(body, foreign) || !strings.Contains(body, fmt.Sprintf("本户%d", j)) || !strings.Contains(body, `"due":true`) {
			t.Fatal("无权读取其他家庭物品，提醒应按住宅当地时间")
		}
	}
	// Concurrent readers and competing editors share the same deployment.
	// An account revision should accept exactly one of the competing writes.
	const parallel = 8
	results := make(chan [3]int, 3*parallel)
	for j, a := range actors {
		for n := 0; n < parallel; n++ {
			go func() {
				status := a.request("GET", "/api/agent/tick", "").Code
				write := a.request("PUT", "/api/agent/memory/"+items[j].String(), fmt.Sprintf(`{"note":"编辑%d"}`, n)).Code
				results <- [3]int{j, status, write}
			}()
		}
	}
	var count [3]int
	for range 3 * parallel {
		res := <-results
		if res[1] != 200 || (res[2] != 200 && res[2] != 409) {
			t.Fatalf("读或竞争写异常 %v", res)
		}
		if res[2] == 200 {
			count[res[0]]++
		}
	}
	if count != [3]int{1, 1, 1} {
		t.Fatalf("每户只有一个已提交更新 %v", count)
	}
}
