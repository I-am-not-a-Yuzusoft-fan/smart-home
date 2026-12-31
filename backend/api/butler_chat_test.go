package api

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/policy"
)

func TestDirectChatDoesNotRouteLocally(t *testing.T) {
	s, _, _, cookie, privateID := newButlerTestServer(t)
	var body, answer string
	code := 200
	calls := 0
	s.SetButler(nil, policy.NewLLMClientWithHTTPClient(policy.OfficialModel("gpt-4.1-mini", "fixture"),
		&http.Client{Transport: llmRoundTripFunc(func(r *http.Request) (*http.Response, error) {
			calls++
			data, err := io.ReadAll(r.Body)
			if err != nil {
				return nil, err
			}
			body = string(data)
			payload, _ := json.Marshal(answer)
			return &http.Response{StatusCode: code, Body: io.NopCloser(strings.NewReader(`{"choices":[{"message":{"content":` + string(payload) + `}}]}`))}, nil
		})}))
	router := s.Router()
	input := map[string]any{"utterance": "打开客厅主灯", "direct": true, "allowExternalLLM": true, "expectedProvider": "openai", "expectedModel": "gpt-4.1", "expectedPersonal": false}
	call := func(status int) policy.IntentResolution {
		t.Helper()
		data, _ := json.Marshal(input)
		req := httptest.NewRequest("POST", "/api/butler/parse", strings.NewReader(string(data)))
		req.AddCookie(cookie)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Requested-With", "fetch")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != status || strings.Contains(rec.Body.String(), "keyword-fallback") {
			t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
		}
		var out policy.IntentResolution
		if status == 200 && (json.Unmarshal(rec.Body.Bytes(), &out) != nil || out.Source != "openai") {
			t.Fatal(rec.Body.String())
		}
		return out
	}
	answer = "我没有设备清单。"
	if res := call(200); res.Status != "answer" || res.Reply != answer || len(res.Actions) != 0 || strings.Contains(body, "卧室主灯") || !strings.Contains(body, `"model":"gpt-4.1"`) {
		t.Fatal(body)
	}
	input["utterance"] = "室温是多少？" + strings.Repeat("哈", 260)
	input["history"] = []policy.ChatTurn{{User: "第一问", Assistant: "第一答"}}
	answer = "这里没有温度数据。"
	if res := call(200); res.Reply != answer || !strings.Contains(body, `"role":"assistant","content":"第一答"`) {
		t.Fatal(body)
	}
	input["utterance"] = "打开客厅主灯"
	code = 503
	call(502)
	code = 200
	input["shareDevices"] = true
	answer = `{"ref":"d2","action":"turn_on"}`
	if res := call(200); res.Status != "confirm" || len(res.Actions) != 1 || res.Actions[0].ItemName != "客厅主灯" || strings.Contains(body, privateID.String()) || !strings.Contains(body, "卧室主灯") {
		t.Fatalf("%+v", res)
	}
	answer = `{"ref":"d99","action":"turn_on"}`
	call(422)
	answer = `{"ref":"d2","action":"delete"}`
	call(422)
	answer = `{"reply":"ok","token":"fake"}`
	call(502)
	count := calls
	input["expectedPersonal"] = true
	call(409)
	input["expectedPersonal"] = false
	input["expectedProvider"] = "gemini"
	call(409)
	input["forceFallback"] = true
	call(403)
	input["forceFallback"] = false
	input["history"] = make([]policy.ChatTurn, 5)
	call(400)
	input["allowExternalLLM"] = false
	call(403)
	if count != calls {
		t.Fatal("unexpected external call")
	}
}
func TestDirectChatBodyBudget(t *testing.T) {
	s, _, _, cookie, _ := newButlerTestServer(t)
	s.SetButler(nil, policy.NewLLMClientWithHTTPClient(policy.OfficialModel("gpt-4.1-mini", "fixture"), &http.Client{Transport: llmRoundTripFunc(func(r *http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"choices":[{"message":{"content":"收到"}}]}`))}, nil
	})}))
	router := s.Router()
	for _, tc := range []struct{ n, code int }{{1500, 200}, {50000, 413}} {
		data, _ := json.Marshal(map[string]any{"utterance": "还有呢", "direct": true, "allowExternalLLM": true, "expectedProvider": "openai", "expectedModel": "gpt-4.1-mini", "expectedPersonal": false, "history": []policy.ChatTurn{{User: "生活建议", Assistant: strings.Repeat("字", tc.n)}}})
		req := httptest.NewRequest("POST", "/api/butler/parse", strings.NewReader(string(data)))
		req.AddCookie(cookie)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Requested-With", "fetch")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != tc.code {
			t.Fatalf("%d bytes, want %d, got %d %s", len(data), tc.code, rec.Code, rec.Body.String())
		}
	}
}
