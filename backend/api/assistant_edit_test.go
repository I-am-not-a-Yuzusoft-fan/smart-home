package api_test

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestUnifiedEditorSession(t *testing.T) {
	a := agentSetup(t, "latest")
	current := func() string {
		res := a.request("GET", "/api/plan", "")
		if res.Code != 200 || res.Header().Get("X-Plan-Revision") == "" {
			t.Fatal("missing page revision")
		}
		return res.Header().Get("X-Plan-Revision")
	}
	call := func(method, path, body, rev, confirmed, home string, want int) string {
		t.Helper()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		a.authorize(req)
		req.Header.Set("X-Agent-Home", home)
		req.Header.Set("X-Plan-Revision", rev)
		if path == "/api/plan/history" {
			req.Header.Set("X-Agent-Undo", "1")
		} else {
			req.Header.Set("X-Agent-Editor", "1")
		}
		req.Header.Set("X-Agent-Confirm", confirmed)
		w := httptest.NewRecorder()
		a.srv.ServeHTTP(w, req)
		if w.Code != want {
			t.Fatalf("%s %s: got %d (want %d) %s", method, path, w.Code, want, w.Body.String())
		}
		return w.Body.String()
	}
	home := a.home.String()
	original := current()
	const preview = "/api/agent/plan/preview"
	const room = `{"version":1,"automatic":true,"walls":[],"room":` + testRoom + `}`
	a.call(t, "POST", preview, room, 403)
	call("PUT", "/api/agent/tools", `{"enabled":true,"dot":true}`, original, "", home, 403)
	var ticket struct {
		Draft json.RawMessage
		Token string
	}
	raw := call("POST", preview, room, original, "", home, 200)
	if err := json.Unmarshal([]byte(raw), &ticket); err != nil || len(ticket.Draft) == 0 || ticket.Token == "" {
		t.Fatal("missing draft")
	}
	call("POST", "/api/agent/plan", `{"token":"`+ticket.Token+`",`+string(ticket.Draft)[1:], original, "", home, 200)
	if strings.Contains(a.call(t, "GET", "/api/agent", "", 200), `"enabled":true`) {
		t.Fatal("editor grant persisted")
	}
	var plan struct{ Walls []struct{ ID string } }
	read := func() int {
		if err := json.Unmarshal([]byte(a.call(t, "GET", "/api/plan", "", 200)), &plan); err != nil {
			t.Fatal(err)
		}
		return len(plan.Walls)
	}
	if read() != 4 {
		t.Fatal("room missing")
	}
	rev := current()
	wall := "/api/walls/" + plan.Walls[0].ID
	call("DELETE", wall, "", rev, "", home, 409)
	call("DELETE", wall, "", rev, original, home, 409)
	call("DELETE", wall, "", rev, rev, a.user.String(), 403)
	call("POST", "/api/plan/selection", `{"action":"delete","wallIds":["`+plan.Walls[0].ID+`"],"version":2}`, rev, "", home, 409)
	if read() != 4 {
		t.Fatal("unconfirmed deletion")
	}
	call("DELETE", wall, "", rev, rev, home, 204)
	if read() != 3 {
		t.Fatal("confirmed delete missing")
	}
	call("DELETE", wall, "", rev, rev, home, 409)
	call("POST", "/api/plan/history", `{"action":"undo"}`, current(), "", home, 204)
	if read() != 4 {
		t.Fatal("undo did not restore the wall")
	}
	call("POST", "/api/plan/history", `{"action":"undo"}`, current(), "", home, 204)
	if read() != 0 {
		t.Fatal("undo did not restore the empty canvas")
	}
	a.call(t, "POST", preview, room, 403)
}

func TestUnifiedModelProposals(t *testing.T) {
	a := agentSetup(t, "latest")
	calls := 0
	reply := `{"edit":{"op":"updateItem","item":1,"rotation":90}}`
	a.withModel(t, func(input string) string { calls++; return reply })
	const input = `{"utterance":"旋转椅子90度","direct":true,"fullEditor":true,"shareDevices":true,"expectedModel":"gpt-4.1-mini","expectedProvider":"openai","expectedPersonal":false,"allowExternalLLM":true,"canvas":{"walls":[],"rooms":[],"items":[{"name":"椅子","type":"椅子","x":20,"y":40,"rotation":0}]}}`
	const parse = "/api/butler/parse"
	a.call(t, "POST", parse, strings.Replace(input, `"shareDevices":true`, `"shareDevices":false`, 1), 403)
	a.call(t, "POST", parse, strings.Replace(input, `"direct":true`, `"direct":false`, 1), 403)
	if calls != 0 {
		t.Fatal("unexpected external request")
	}
	a.call(t, "POST", parse, strings.Replace(input, "旋转椅子90度", "不要旋转椅子", 1), 422)
	a.call(t, "POST", parse, strings.Replace(input, `"fullEditor":true`, `"fullEditor":false`, 1), 422)
	if !strings.Contains(a.call(t, "POST", parse, input, 200), `"rotation":90`) {
		t.Fatal("missing proposal")
	}
	reply = `{"edit":{"op":"deleteItem","item":2}}`
	a.call(t, "POST", parse, input, 422)
	reply = `{"edit":{"op":"deleteItem","item":1,"confirmed":true}}`
	a.call(t, "POST", parse, input, 502)
	reply = `{"edit":{"op":"deleteItem","item":1},"action":"turn_on","ref":"d1"}`
	a.call(t, "POST", parse, input, 422)
	if got := a.call(t, "GET", "/api/items", "", 200); strings.Contains(got, "椅子") {
		t.Fatal("parse changed inventory")
	}
}
func TestUnifiedEditorSharesOneNumberingAndActualReadings(t *testing.T) {
	a := agentSetup(t, "latest")
	id := a.lamp(t)
	const msg = `{"utterance":"打开阅读灯","direct":true,"fullEditor":true,"shareDevices":true,"expectedModel":"gpt-4.1-mini","expectedProvider":"openai","expectedPersonal":false,"allowExternalLLM":true,"canvas":{"rooms":[],"walls":[],"items":[{"name":"茶几","type":"茶几","key":"table","x":20,"y":40,"rotation":0},{"name":"阅读灯","type":"灯","key":"lamp","x":20,"y":40,"rotation":0}]}}`
	reply := `{"edit":{"op":"control","item":2,"capability":"on","value":true}}`
	a.withModel(t, func(raw string) string {
		var model struct{ Messages []struct{ Content string } }
		if json.Unmarshal([]byte(raw), &model) != nil || len(model.Messages) < 2 || strings.Contains(raw, id.String()) {
			t.Fatal("invalid projection")
		}
		_, data, _ := strings.Cut(model.Messages[0].Content, "\ncanvas=")
		var c struct {
			Items []struct {
				Index    int
				Name     string
				Readings map[string]any
			}
		}
		if json.NewDecoder(strings.NewReader(data)).Decode(&c) != nil || len(c.Items) != 2 || c.Items[1].Index != 2 || c.Items[1].Readings["on"] != false || c.Items[0].Readings != nil || strings.Contains(data, `"ref":"d1"`) {
			t.Error("device numbering or readings do not match the editor")
		}
		return reply
	})
	a.call(t, "POST", "/api/butler/parse", msg, 200)
	reply = `{"edit":{"op":"control","item":1,"capability":"on","value":true}}`
	a.call(t, "POST", "/api/butler/parse", msg, 422)
	reply = `{"reply":"阅读灯已打开。"}`
	if got := a.call(t, "POST", "/api/butler/parse", msg, 200); strings.Contains(got, "阅读灯已打开") || !strings.Contains(got, "未执行") {
		t.Fatal("model claimed success without command")
	}
}
