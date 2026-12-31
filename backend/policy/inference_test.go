package policy

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestModelPlanningContracts(t *testing.T) {
	for _, tc := range []struct {
		model, url string
		image      bool
	}{
		{DefaultLLMModel, "https://api.deepseek.com/chat/completions", true},
		{"deepseek-v4-pro", "https://api.deepseek.com/chat/completions", false},
		{"gpt-4.1-mini", "https://api.openai.com/v1/chat/completions", true},
		{"gemini-3.1-flash-lite", "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", true},
	} {
		t.Run(tc.model, func(t *testing.T) {
			calls := 0
			llm := NewLLMClientWithHTTPClient(OfficialModel(tc.model, "local-fixture"), &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				calls++
				var data map[string]any
				raw, _ := io.ReadAll(r.Body)
				if r.URL.String() != tc.url || r.Header.Get("Authorization") != "Bearer local-fixture" || json.Unmarshal(raw, &data) != nil || data["model"] != tc.model || (data["thinking"] != nil) != (ModelProvider(tc.model) == "deepseek") || strings.Contains(string(raw), "data:image/jpeg;base64,") != tc.image {
					t.Fatal("wrong model contract")
				}
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"choices":[{"message":{"content":"{\"tool\":\"reply\"}"}}]}`))}, nil
			})})
			img := "YWJj"
			if !tc.image {
				if _, e := llm.CompleteJSON(context.Background(), "go", "prompt", img); e == nil || calls > 0 {
					t.Fatal("text model received an image")
				}
				img = ""
			}
			out, e := llm.CompleteJSON(context.Background(), "system", "task", img)
			if e != nil || string(out) != `{"tool":"reply"}` || calls != 1 {
				t.Fatal(e)
			}
		})
	}
}
func TestInferenceRefusesRedirectAndUnrelatedKeys(t *testing.T) {
	for _, k := range []string{"LLM_API_KEY", "LLM_BASE_URL", "OPENAI_API_KEY", "GEMINI_API_KEY"} {
		t.Setenv(k, "")
	}
	t.Setenv("DEEPSEEK_API_KEY", "deepseek-only")
	t.Setenv("LLM_MODEL", "gpt-4.1-mini")
	if LoadLLMConfigFromEnv().APIKey != "" {
		t.Fatal("picked up unrelated provider key")
	}
	t.Setenv("OPENAI_API_KEY", "openai-only")
	cfg := LoadLLMConfigFromEnv()
	if cfg.APIKey != "openai-only" {
		t.Fatal("could not use selected key")
	}
	t.Setenv("LLM_BASE_URL", "https://custom.invalid")
	if LoadLLMConfigFromEnv().APIKey != "" {
		t.Fatal("forwarded vendor key to a custom base")
	}
	calls := 0
	client := NewLLMClientWithHTTPClient(cfg, &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		return &http.Response{StatusCode: 307, Header: http.Header{"Location": []string{"https://other.invalid"}}, Body: io.NopCloser(strings.NewReader(""))}, nil
	})})
	if _, err := client.CompleteJSON(context.Background(), "task", "private", ""); err == nil || calls != 1 {
		t.Fatal("redirect should not forward prompts")
	}
}

func TestModelPlanningPinsVision(t *testing.T) {
	flash := NewLLMClient(OfficialModel("deepseek-flash", "fake"))
	pro := flash.SelectVersion("deepseek", "deepseek-v4-pro")
	if !flash.Vision() || pro == nil || pro.Vision() || !pro.SelectVersion("deepseek", "deepseek-flash").Vision() {
		t.Fatal("vision must follow model selection, not the stored key")
	}
	if NewLLMClient(LLMConfig{Model: "deepseek-flash", APIKey: "fake", BaseURL: "https://custom.invalid"}).Vision() {
		t.Fatal("custom endpoint must not inherit vision by name")
	}
}
