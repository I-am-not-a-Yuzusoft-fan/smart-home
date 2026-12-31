package api

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/policy"
)

func TestSessionAcrossBodyLimits(t *testing.T) {
	s, _, _, cookie, _ := newButlerTestServer(t)
	calls := 0
	s.SetButler(nil, policy.NewLLMClientWithHTTPClient(policy.OfficialModel("gpt-4.1-mini", "fixture"), &http.Client{Transport: llmRoundTripFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		body, _ := io.ReadAll(r.Body)
		if !strings.Contains(string(body), "最早一轮") || !strings.Contains(string(body), "最后一轮") {
			t.Error("lost an exchange before model transport")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"choices":[{"message":{"content":"收到"}}]}`))}, nil
	})}))
	router := s.Router()
	for _, tc := range []struct{ n, length, code int }{
		{5, 3800, 200}, {50, 2300, 200}, {511, 100, 200}, {2048, 12, 200}, {2049, 12, 400}, {55, 3400, 413},
	} {
		t.Run(fmt.Sprint(tc.n), func(t *testing.T) {
			history := make([]policy.ChatTurn, tc.n)
			for i := range history {
				history[i] = policy.ChatTurn{User: strings.Repeat("灯", tc.length), Assistant: strings.Repeat("答", tc.length)}
			}
			history[0].User += "最早一轮"
			history[len(history)-1].Assistant += "最后一轮"
			input, _ := json.Marshal(map[string]any{"utterance": "还记得吗", "direct": true, "allowExternalLLM": true, "expectedProvider": "openai", "expectedModel": "gpt-4.1-mini", "expectedPersonal": false, "history": history})
			r := httptest.NewRequest("POST", "/api/butler/parse", strings.NewReader(string(input)))
			r.AddCookie(cookie)
			r.Header.Set("Content-Type", "application/json")
			r.Header.Set("X-Requested-With", "fetch")
			w := httptest.NewRecorder()
			router.ServeHTTP(w, r)
			if w.Code != tc.code {
				t.Errorf("%d bytes, want %d got %d %s", len(input), tc.code, w.Code, w.Body.String())
			}
		})
	}
	if calls != 4 {
		t.Errorf("calls = %d", calls)
	}
}

func TestSavedCredentialInvalidatesOldChatGrant(t *testing.T) {
	s, _, _, _, _ := newButlerTestServer(t)
	s.models.dir = t.TempDir()
	r := httptest.NewRequest("GET", "/api/butler/model", nil)
	r = r.WithContext(context.WithValue(r.Context(), accountKey{}, Account{Role: "admin"}))
	cfg := personalModel{Model: "deepseek-flash", APIKey: "synthetic-key"}
	if err := s.savePersonalModel(r, cfg); err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	s.GetButlerModel(w, r)
	var scope struct {
		KeyRevision   string
		ContextTokens int
		HistoryBytes  int
	}
	if json.Unmarshal(w.Body.Bytes(), &scope) != nil || scope.KeyRevision == "" || strings.Contains(w.Body.String(), cfg.APIKey) || scope.ContextTokens != 1_000_000 || scope.HistoryBytes < 800000 {
		t.Fatal("invalid revision metadata")
	}
	personal := true
	if _, err := s.selectedModel(r, "deepseek", cfg.Model, &personal, scope.KeyRevision); err != nil {
		t.Fatal(err)
	}
	cfg.APIKey = "rotated-synthetic"
	if err := s.savePersonalModel(r, cfg); err != nil {
		t.Fatal(err)
	}
	if _, err := s.selectedModel(r, "deepseek", cfg.Model, &personal, scope.KeyRevision); err == nil {
		t.Fatal("old grant followed a new key")
	}
	if _, err := s.selectedModel(r, "deepseek", cfg.Model, &personal, "prior"); err == nil {
		t.Fatal("unversioned credential followed a new key")
	}
}
