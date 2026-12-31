package api_test

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
)

type afterAssistantWrite struct {
	api.CommandHandler
	after func(*control.CommandResult)
}

func (h afterAssistantWrite) Handle(ctx context.Context, command control.Command) (control.CommandResult, error) {
	res, err := h.CommandHandler.Handle(ctx, command)
	if err == nil {
		h.after(&res)
	}
	return res, err
}

func TestHomeHarnessVerifiesBeforeSuccess(t *testing.T) {
	for _, change := range []string{"ok", "diverged", "missing", "receipt", "source"} {
		t.Run(change, func(t *testing.T) {
			a := agentSetup(t, "latest")
			id := a.lamp(t)
			a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"dot":true,"inventory":true,"control":true}`, 200)
			const path = "/api/agent/dot/switch"
			req := fmt.Sprintf(`{"itemId":"%s","on":true}`, id)
			token := dotToken(t, a.call(t, "POST", path, req, 200))
			confirm := `{"token":"` + token + `",` + req[1:]
			calls := 0
			a.wrapCommands = func(h api.CommandHandler) api.CommandHandler {
				return afterAssistantWrite{h, func(r *control.CommandResult) {
					calls++
					switch change {
					case "diverged":
						a.fixture(t, `UPDATE capability_state SET value='false',updated_at=now() WHERE item_id=$1 AND capability_key='on'`, id)
					case "missing":
						a.fixture(t, `DELETE FROM capability_state WHERE item_id=$1 AND capability_key='on'`, id)
					case "receipt":
						r.Value = false
					case "source":
						a.fixture(t, `UPDATE capability_state SET source='timeout' WHERE item_id=$1 AND capability_key='on'`, id)
					}
				}}
			}
			a.serve(t, "latest")
			if change == "ok" {
				var result struct {
					Status, Verified string
					Value            *bool
					Observation      struct {
						ItemId, CapabilityKey, Source, UpdatedAt string
						Value                                    *bool
					}
				}
				if err := json.Unmarshal([]byte(a.call(t, "POST", path, confirm, 200)), &result); err != nil || result.Status != "ok" || result.Verified != "simulator" || result.Value == nil || !*result.Value {
					t.Fatalf("missing checked receipt %+v %v", result, err)
				}
				obs := result.Observation
				if obs.ItemId != id.String() || obs.CapabilityKey != "on" || obs.Value == nil || !*obs.Value || obs.Source == "" || obs.UpdatedAt == "" {
					t.Fatal("missing the same observation that proved the receipt", obs)
				}
			} else if s := a.call(t, "POST", path, confirm, 503); !strings.Contains(s, "核实") {
				t.Fatal("未证实的结果不能报告成功", s)
			}
			if calls != 1 {
				t.Fatalf("核实不能重发命令，实际 %d 次", calls)
			}
		})
	}
}

func TestHomeHarnessPrivateCheckup(t *testing.T) {
	a, b := agentSetup(t, "latest"), agentSetup(t, "latest")
	const catalog = "/api/agent/skills"
	const check = "/api/agent/checkup"
	const grant = "/api/agent/tools"
	lamp := a.lamp(t)
	foreign := b.lamp(t)
	b.fixture(t, `UPDATE item SET name='另户绝密' WHERE id=$1`, foreign)
	a.fixture(t, `UPDATE capability_state SET value='true' WHERE item_id=$1`, lamp)
	a.fixture(t, `INSERT INTO item(id,type_key,name,household_id,attrs) VALUES(gen_random_uuid(),'lamp','未接入的小灯',$1,'{"note":"不允许外发"}'),(gen_random_uuid(),'smart_plug','微波炉',$1,'{}')`, a.home)
	a.call(t, "GET", check, "", 403)
	s := a.call(t, "GET", catalog, "", 200)
	if strings.Contains(s, "check_home") || strings.Contains(s, "switch") {
		t.Fatal("tool discovery over-granted", s)
	}
	a.call(t, "PUT", grant, `{"enabled":true,"inventory":true,"dot":true}`, 200)
	s = a.call(t, "GET", catalog, "", 200)
	if !strings.Contains(s, "check_home") || strings.Contains(s, `"switch"`) {
		t.Fatal("discovery diverged from permissions", s)
	}
	s = a.call(t, "GET", check, "", 200)
	for _, need := range []string{"阅读灯", "仿真", "未接入的小灯", "未上报", "微波炉", "现场核对", "只读"} {
		if !strings.Contains(s, need) {
			t.Errorf("missing %s in %s", need, s)
		}
	}
	for _, private := range []string{"另户绝密", "不允许外发", lamp.String(), a.user.String(), "binding", "所有设备安全"} {
		if strings.Contains(s, private) {
			t.Errorf("unexpected checkup data %s", s)
		}
	}
	a.fixture(t, `UPDATE capability_state SET source='timeout' WHERE item_id=$1`, lamp)
	if s := a.call(t, "GET", check, "", 200); !strings.Contains(s, "超时") {
		t.Fatal("timeout hidden", s)
	}
	a.call(t, "PUT", grant, `{}`, 200)
	a.call(t, "GET", check, "", 403)
	var count int
	if err := a.pool.QueryRow(context.Background(), "SELECT count(*) FROM command_log WHERE household_id=$1", a.home).Scan(&count); err != nil || count != 0 {
		t.Fatalf("checkup issued a write %d %v", count, err)
	}
}

func TestHomeHarnessReadToolsAndReminderIntent(t *testing.T) {
	a := agentSetup(t, "latest")
	a.lamp(t)
	const grant = `{"enabled":true,"inventory":true,"memory":true,"reminders":true,"dot":true,"control":true}`
	a.call(t, "PUT", "/api/agent/tools", grant, 200)
	calls := 0
	var answer string
	a.withModel(t, func(payload string) string {
		calls++
		// Dot has no layout or wall-edit permission in these turns.
		if strings.Contains(payload, "draft.canAdd") || strings.Contains(payload, "[layout]") {
			t.Error("unavailable layout protocol in model input")
		}
		return answer
	})
	turn := func(prompt string, code int) string {
		base := strings.Replace(dotTask, `"consent"`, `"inventory":true,"consent"`, 1)
		return a.call(t, "POST", infer, strings.Replace(base, "明晚提醒我去上课", prompt, 1), code)
	}
	answer = `{"tool":"check_home"}`
	if body := turn("帮我做离家检查", 200); !strings.Contains(body, `"tool":"check_home"`) {
		t.Fatal(body)
	}
	answer = `{"tool":"list_routines","text":"已执行了全部任务"}`
	if body := turn("列出我的计划", 200); !strings.Contains(body, "list_routines") || strings.Contains(body, "已执行") {
		t.Fatal(body)
	}
	answer = `{"tool":"check_home","index":1,"text":"伪造指令"}`
	turn("检查全屋", 400)
	answer = `{"tool":"routine","routine":{"title":"误读","repeat":"daily","actions":[{"index":1,"minute":540,"on":false}]}}`
	for _, prompt := range []string{"每天九点提醒我关灯", "每周二早上关灯"} {
		if body := turn(prompt, 200); !strings.Contains(body, `"tool":"reply"`) || strings.Contains(body, `"actions"`) {
			t.Fatal(body)
		}
	}
	if calls != 5 {
		t.Fatalf("unexpected model requests %d", calls)
	}
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"dot":true}`, 200)
	answer = `{"tool":"check_home"}`
	a.call(t, "POST", infer, dotTask, 403)
}

func TestHomeHarnessReplyAliasesAndEvidence(t *testing.T) {
	a := agentSetup(t, "latest")
	id := a.lamp(t)
	a.fixture(t, `INSERT INTO capability_state(item_id,capability_key,value,source,updated_at) VALUES
 ($1,'brightness','60','manual',now()),($1,'volume','99','timeout',now())`, id)
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"inventory":true,"dot":true,"control":true}`, 200)
	input := strings.Replace(strings.Replace(dotTask, "明晚提醒我去上课", "查一下阅读灯有多亮", 1), `"consent"`, `"inventory":true,"consent"`, 1)
	calls := 0
	answer := `{"type":"reply","text":"亮度为60%。"}`
	a.withModel(t, func(_ string) string {
		calls++
		if calls == 1 {
			return `{"tool":"read","index":1}`
		}
		return answer
	})
	s := a.call(t, "POST", infer, input, 200)
	if !strings.Contains(s, `"tool":"reply"`) || !strings.Contains(s, `"steps":2`) || !strings.Contains(s, `"brightness"`) || !strings.Contains(s, `"simulator"`) || strings.Contains(s, "volume") || strings.Contains(s, id.String()) {
		t.Fatal("missing or excessive evidence", s)
	}
	for _, bad := range []string{`{"type":"switch","index":1,"on":true}`, `{"type":"reply","text":"聊天","itemId":1}`, `{"type":"reply","tool":"switch","on":true,"index":1}`, `{"type":"reply","text":"确认","value":true}`} {
		answer = bad
		a.call(t, "POST", infer, input, 400)
	}
	if calls != 6 {
		t.Fatal("unexpected tool loop", calls)
	}
}

func TestHomeHarnessLimitsManualSkillAcrossBothChats(t *testing.T) {
	a := agentSetup(t, "latest")
	a.lamp(t)
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"inventory":true,"dot":true,"control":true,"memory":true,"reminders":true,"trace":true}`, 200)
	answer := `{"tool":"switch","index":1,"on":true}`
	a.withModel(t, func(raw string) string {
		var model struct{ Messages []struct{ Content string } }
		if json.Unmarshal([]byte(raw), &model) != nil || len(model.Messages) < 2 {
			t.Fatal("invalid payload")
		}
		if strings.Contains(raw, "$observations") {
			if strings.Contains(model.Messages[0].Content, `"op":"control"`) || strings.Contains(model.Messages[0].Content, `"tool":"switch"`) || strings.Contains(raw, "example-unshared-writable") || strings.Contains(model.Messages[1].Content, `"writable"`) {
				t.Error("read-only turn advertised write capabilities")
			}
		}
		return answer
	})
	base := strings.Replace(dotTask, `"consent"`, `"inventory":true,"consent"`, 1)
	dot := func(p string, want int) string {
		return a.call(t, "POST", infer, strings.Replace(base, "明晚提醒我去上课", p, 1), want)
	}
	const canvas = `"canvas":{"catalog":[{"key":"lamp","name":"灯","mount":"none","writable":["example-unshared-writable"]}],"walls":[],"rooms":[]},`
	base = strings.Replace(base, `"inventory":true`, canvas+`"inventory":true`, 1)
	dot("$observations 阅读灯亮度", 403)
	dot("$memory 阅读灯偏好", 403)
	dot("$routines 回家流程", 403)
	dot("$controls 打开阅读灯", 200)
	dot("能不能帮我打开阅读灯", 200)
	answer = `{"tool":"switch","index":1,"capability":"brightness","value":60}`
	dot("帮我把阅读灯调亮一点", 200)
	answer = `{"tool":"switch","index":1,"on":true}`
	for _, q := range []string{"阅读灯亮吗", "灯开着没有", "别开灯", "阅读灯的亮度是多少", "只查看阅读灯状态", "开 灯 了 吗", "Is the desk light on?"} {
		if got := dot(q, 200); !strings.Contains(got, `"tool":"reply"`) || strings.Contains(got, "itemId") {
			t.Errorf("question %s proposed control", q)
		}
	}
	const req = `{"utterance":"PROMPT","direct":true,"fullEditor":true,"shareDevices":true,"expectedModel":"gpt-4.1-mini","expectedProvider":"openai","expectedPersonal":false,"allowExternalLLM":true,"canvas":{"catalog":[{"key":"lamp","name":"灯","mount":"none","writable":["example-unshared-writable"]}],"rooms":[],"walls":[],"items":[{"name":"阅读灯","type":"灯","key":"lamp","x":20,"y":40,"rotation":0}]}}`
	chat := func(p string, want int) {
		a.call(t, "POST", "/api/butler/parse", strings.Replace(req, "PROMPT", p, 1), want)
	}
	answer = `{"edit":{"op":"moveItem","item":1,"dx":20}}`
	chat("$observations 阅读灯亮度", 422)
	chat("$controls 把阅读灯调亮", 422)
	chat("阅读灯亮吗", 422)
	chat("$layout 把阅读灯右移20厘米", 200)
	answer = `{"edit":{"op":"control","item":1,"capability":"on","value":true}}`
	chat("$layout 把阅读灯右移20厘米", 422)
	chat("$observations 阅读灯亮度", 422)
	chat("$controls 打开阅读灯", 200)
}
