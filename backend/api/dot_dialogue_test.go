package api_test

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func TestPreviewContextNeedsAnUnspentTicket(t *testing.T) {
	a := agentSetup(t, "latest")
	id := a.lamp(t)
	a.call(t, "PUT", "/api/agent/tools", dotRoutineGrant, 200)
	preview, original := routineBodies(id)
	private := func(body string) string { return strings.Replace(body, "回家", "PRIVATE_DRAFT_TITLE", 1) }
	preview = private(preview)
	publish := func(token string) string { return private(original(token)) }
	count := 0
	var ticket string
	a.withModel(t, func(raw string) string {
		count++
		if strings.Contains(raw, ticket) || strings.Contains(raw, id.String()) || strings.Contains(raw, "editingPreview") || strings.Contains(raw, "PRIVATE_DRAFT_TITLE") || strings.Contains(raw, `"name":"switch"`) {
			t.Error("preview details sent outside their scope")
		}
		if !strings.Contains(raw, "editingRoutine") || !strings.Contains(raw, "1020") {
			t.Error("no verified revision")
		}
		return `{"tool":"routine","routine":{"title":"新标题","repeat":"weekdays","actions":[{"index":1,"minute":1080,"on":true}]}}`
	})
	ticket = dotToken(t, a.call(t, "POST", schedules, preview, 200))
	payload := fmt.Sprintf(`{"provider":"openai","model":"gpt-4.1-mini","mode":"dot","prompt":"改成工作日六点","consent":true,"inventory":true,"dialogue":true,"editingPreview":%s}`, strings.Replace(publish(ticket), `"op":"publish",`, "", 1))
	a.call(t, "POST", infer, strings.Replace(payload, "1020", "1021", 1), 409)
	a.call(t, "POST", infer, strings.Replace(payload, `"dialogue":true`, `"dialogue":false`, 1), 403)
	data := a.call(t, "POST", infer, payload, 200)
	if !strings.Contains(data, `"minute":1080`) || strings.Contains(data, ticket) {
		t.Error("draft was not re-planned")
	}
	a.call(t, "POST", infer, payload, 409)
	a.call(t, "POST", schedules, publish(ticket), 409)
	if count != 1 || strings.Contains(a.call(t, "GET", "/api/agent", "", 200), `"repeat":`) {
		t.Error("revision must not publish")
	}
}

// Simulate provider drift at the real HTTP boundary. Recovery may make at
// most one further model call, without passing back the malformed proposal.
func TestReadingQuestionRequiresDeviceEvidence(t *testing.T) {
	a := agentSetup(t, "latest")
	id := a.lamp(t)
	a.fixture(t, `INSERT INTO capability_state(item_id,capability_key,value,source,updated_at) VALUES ($1,'brightness','60','manual',now())`, id)
	a.call(t, "PUT", "/api/agent/tools", dotRoutineGrant, 200)
	calls := 0
	a.withModel(t, func(body string) string {
		calls++
		return `{"tool":"reply","text":"对，亮度还是 50%，已经关闭了。"}`
	})
	request := strings.Replace(strings.Replace(dotTask, "明晚提醒我去上课", "阅读灯的亮度还是 50% 吗？", 1), `"consent"`, `"inventory":true,"dialogue":true,"consent"`, 1)
	for _, tc := range []struct {
		body string
		want bool
	}{
		{request, true},
		{strings.Replace(request, `"inventory":true`, `"inventory":false`, 1), false},
		{strings.Replace(request, "阅读灯", "未知灯具", 1), false},
	} {
		data := a.call(t, "POST", infer, tc.body, 200)
		if strings.Contains(data, "50%") || strings.Contains(data, "已经关闭") || strings.Contains(data, `"value":60`) != tc.want || strings.Contains(data, `"evidence"`) != tc.want {
			t.Error("unverified readings in answer", data)
		}
	}
	if calls != 3 {
		t.Errorf("unexpected external calls %d", calls)
	}
}

func TestRecoverToolAnswers(t *testing.T) {
	a := agentSetup(t, "latest")
	id := a.lamp(t)
	a.fixture(t, `INSERT INTO capability_state(item_id,capability_key,value,source,updated_at) VALUES ($1,'brightness','60','manual',now())`, id)
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"inventory":true,"dot":true,"control":true}`, 200)
	var first, second string
	step := 0
	a.withModel(t, func(body string) string {
		step++
		if strings.Contains(body, "UNTRUSTED_RESULT") || strings.Contains(body, id.String()) {
			t.Error("leaked an untrusted model result or identifier")
		}
		if step == 1 {
			return first
		}
		if step > 2 {
			t.Error("exceeded consented calls")
		}
		return second
	})
	request := strings.Replace(strings.Replace(dotTask, "明晚提醒我去上课", "刚才那个确认完了吗", 1), `"consent"`, `"inventory":true,"dialogue":true,"history":["用户 关掉阅读灯\n助手 尚待确认。"],"consent"`, 1)
	for _, tc := range []struct{ name, answer, again, want string }{
		{"bad field", `{"tool":"read","itemId":"UNTRUSTED_RESULT"}`, `{"tool":"reply","text":"你是想查任务回执，还是灯现在的状态？"}`, "你是想查任务回执"},
		{"no privilege after error", `{"tool":"reply","index":1,"value":true}`, `{"tool":"switch","index":1,"on":false}`, "未执行"},
		{"malformed twice", `{"tool":"read","index":"x"}`, `{"tool":"read","index":"UNTRUSTED_RESULT"}`, "未执行"},
		{"bad JSON", `{"tool":`, `{"tool":"reply","text":"我还没有核实结果。"}`, "我还没有核实"},
		{"natural explanation", `{"tool":`, "暂时没有可靠的回执，可以先核对操作记录。", "核对操作记录"},
		{"read twice", `{"tool":"read","index":1}`, `{"tool":"read","index":1}`, "brightness"},
		{"evidence despite malformed answer", `{"tool":"read","index":1}`, `{"tool":"reply","read":1}`, "brightness"},
		{"evidence despite malformed JSON", `{"tool":"read","index":1}`, `{`, "brightness"},
		{"evidence is not an approval", `{"tool":"read","index":1}`, `{"tool":"switch","index":1,"on":true}`, "brightness"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			first, second, step = tc.answer, tc.again, 0
			got := a.call(t, "POST", infer, request, 200)
			var res struct {
				Tool, Text string
				Steps      int
			}
			if json.Unmarshal([]byte(got), &res) != nil || res.Tool != "reply" || res.Steps != 2 || step != 2 || !strings.Contains(got, tc.want) || strings.Contains(got, "UNTRUSTED_RESULT") || strings.Contains(got, `"itemId"`) || strings.Contains(got, "参数无效") {
				t.Error("unsafe or unhelpful recovery", got, step)
			}
		})
	}
}

func TestDotConversationWithoutDeviceSharing(t *testing.T) {
	a := agentSetup(t, "latest")
	a.lamp(t)
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"dot":true,"inventory":true,"control":true}`, 200)
	count := 0
	a.withModel(t, func(body string) string {
		count++
		if strings.Contains(body, "阅读灯") || strings.Contains(body, `"response_format"`) || !strings.Contains(body, "薄荷绿") {
			t.Error("a plain conversation needs the user's history, no inventory or JSON mode")
		}
		return "你说过喜欢薄荷绿，书房配浅木色会比较柔和。"
	})
	body := `{"mode":"dot","dialogue":true,"consent":true,"provider":"openai","model":"gpt-4.1-mini","prompt":"刚才那个颜色怎么搭配？","history":["用户 我喜欢薄荷绿\n助手 我知道了。"]}`
	out := a.call(t, "POST", infer, body, 200)
	if count != 1 || !strings.Contains(out, "浅木色") || !strings.Contains(out, `"tool":"reply"`) {
		t.Fatalf("lost normal chat: %s, calls=%d", out, count)
	}
}

func TestDotBlankDoesNotSpendAnotherCallOnRepair(t *testing.T) {
	a := agentSetup(t, "latest")
	a.lamp(t)
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"inventory":true,"dot":true}`, 200)
	count := 0
	a.withModel(t, func(_ string) string { count++; return "" })
	body := `{"mode":"dot","dialogue":true,"inventory":true,"consent":true,"provider":"openai","model":"gpt-4.1-mini","prompt":"接着聊一下家里的灯"}`
	response := a.call(t, "POST", infer, body, 502)
	if count != 1 || !strings.Contains(response, "空回复") {
		t.Fatalf("expected one request and an empty response diagnosis: %d %s", count, response)
	}
}

func TestLongDotHistoryTransport(t *testing.T) {
	a := agentSetup(t, "latest")
	a.lamp(t)
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"inventory":true,"dot":true}`, 200)
	calls := 0
	a.withModel(t, func(body string) string {
		calls++
		var req struct {
			Tools []struct{ Function struct{ Name string } }
		}
		if json.Unmarshal([]byte(body), &req) != nil {
			t.Error("invalid JSON")
		}
		names := map[string]bool{}
		for _, tool := range req.Tools {
			names[tool.Function.Name] = true
		}
		if !names["task_result"] || !names["read"] || !names["follow_result"] || names["switch"] || names["remember"] || names["remind"] || names["layout"] {
			t.Errorf("wrong offers %v", names)
		}
		if !strings.Contains(body, "第一轮问题") || !strings.Contains(body, "最后一轮回复") {
			t.Error("lost Dot history")
		}
		return `{"tool":"reply","text":"你之前提到了客厅。"}`
	})
	for _, tc := range []struct{ n, code int }{{6, 200}, {135, 200}, {240, 413}} {
		h := make([]string, tc.n)
		for i := range h {
			h[i] = "用户 " + strings.Repeat("问", 480) + "\n助手 " + strings.Repeat("答", 985)
		}
		h[0] = "第一轮问题" + h[0]
		h[len(h)-1] += "最后一轮回复"
		var input map[string]any
		_ = json.Unmarshal([]byte(dotTask), &input)
		input["inventory"] = true
		input["dialogue"] = true
		input["history"] = h
		data, _ := json.Marshal(input)
		a.call(t, "POST", infer, string(data), tc.code)
	}
	if calls != 2 {
		t.Errorf("wrong number of requests %d", calls)
	}
}
