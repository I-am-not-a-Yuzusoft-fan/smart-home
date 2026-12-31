package api_test

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestAgentCanvasConsent(t *testing.T) {
	a := agentSetup(t, "latest")
	calls := 0
	a.withModel(t, func(input string) string {
		calls++
		if !strings.Contains(input, "选中的小沙发") || !strings.Contains(input, "selected") || strings.Contains(input, a.home.String()) || strings.Contains(input, a.user.String()) {
			t.Error("expected the selected canvas item and no private identifiers")
		}
		if strings.Contains(input, "你是用户的 AI 助手") {
			return "在客厅"
		}
		return `{"tool":"reply","text":"在客厅"}`
	})
	const c = `{"walls":[],"rooms":[],"items":[{"name":"选中的小沙发","type":"沙发","room":"客厅","x":20,"y":40,"rotation":0,"selected":true}]}`
	const input = `{"mode":"agent","provider":"openai","model":"gpt-4.1-mini","prompt":"这是什么","consent":true,"canvas":` + c + `}`
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"trace":true}`, 200)
	a.call(t, "POST", infer, input, 403)
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"trace":true,"inventory":true}`, 200)
	a.call(t, "POST", infer, strings.Replace(input, `"selected":true`, `"attrs":{"private":1}`, 1), 400)
	a.call(t, "POST", infer, strings.Replace(input, "选中的小沙发", strings.Repeat("x", 41<<10), 1), 400)
	a.call(t, "POST", infer, strings.Replace(input, `"consent":true`, `"consent":false`, 1), 403)
	if calls != 0 {
		t.Fatal("a denied request contacted the model")
	}
	a.call(t, "POST", infer, input, 200)
	const direct = `{"utterance":"这是什么","direct":true,"expectedModel":"gpt-4.1-mini","expectedProvider":"openai","expectedPersonal":false,"allowExternalLLM":true,"canvas":` + c + `}`
	a.call(t, "POST", "/api/butler/parse", strings.Replace(direct, `"direct":true`, `"direct":false`, 1), 403)
	a.call(t, "POST", "/api/butler/parse", direct, 200)
	if calls != 2 {
		t.Errorf("model calls %d", calls)
	}
}

func TestAgentUndoProtectsManualEdits(t *testing.T) {
	a := agentSetup(t, "latest")
	a.call(t, "GET", "/api/plan", "", 200)
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"trace":true,"import":true}`, 200)
	v := a.call(t, "POST", "/api/agent/plan/preview", `{"version":1,"automatic":true,"walls":[],"room":`+testRoom+`}`, 200)
	var val struct {
		Draft json.RawMessage
		Token string
	}
	if err := json.Unmarshal([]byte(v), &val); err != nil {
		t.Fatal(err)
	}
	a.call(t, "POST", "/api/agent/plan", `{"token":"`+val.Token+`",`+string(val.Draft)[1:], 200)
	undo := func(action, actor string, want int) {
		t.Helper()
		req := httptest.NewRequest("POST", "/api/plan/history", strings.NewReader(`{"action":"`+action+`"}`))
		a.authorize(req)
		req.Header.Set("X-Agent-Undo", "1")
		req.Header.Set("X-Agent-User", actor)
		w := httptest.NewRecorder()
		a.srv.ServeHTTP(w, req)
		if w.Code != want {
			t.Fatalf("undo %d instead of %d: %s", w.Code, want, w.Body.String())
		}
	}
	undo("undo", a.home.String(), 409)
	undo("reset", a.user.String(), 409)
	a.call(t, "POST", "/api/items", `{"typeKey":"sofa","name":"手动沙发","x":100,"y":100,"rotation":0}`, 201)
	undo("undo", a.user.String(), 409)
	if !strings.Contains(a.call(t, "GET", "/api/items", "", 200), "手动沙发") {
		t.Fatal("lost manual edit")
	}
	a.call(t, "POST", "/api/plan/history", `{"action":"undo"}`, 204)
	undo("undo", a.user.String(), 409)
}
