package policy

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func TestParseUtteranceWithHistoryPreservesExplicitHistory(t *testing.T) {
	var got chatRequest
	client := NewLLMClient(LLMConfig{BaseURL: "https://llm.invalid", APIKey: "test-key", Model: "test-model"})
	client.http = &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			return nil, err
		}
		return &http.Response{
			StatusCode: http.StatusOK,
			Body:       io.NopCloser(strings.NewReader(`{"choices":[{"message":{"content":"{\"action\":\"turn_on\"}"}}]}`)),
			Header:     make(http.Header),
			Request:    r,
		}, nil
	})}
	history := []string{"turn-1", "turn-2", "turn-3", "turn-4", "turn-5"}
	if _, err := client.ParseUtteranceWithHistory(context.Background(), history, "current"); err != nil {
		t.Fatalf("ParseUtteranceWithHistory failed: %v", err)
	}

	if len(got.Messages) != len(history)+2 {
		t.Fatalf("expected system prompt, all provided history and the current input, got %d messages", len(got.Messages))
	}
	if got.Messages[1].Content != "turn-1" || got.Messages[len(got.Messages)-1].Content != "current" {
		t.Fatalf("expected the earliest provided turn and current input, got %#v", got.Messages)
	}
	if _, err := client.ParseUtteranceWithHistory(t.Context(), []string{strings.Repeat("长", 12000)}, "current"); err == nil {
		t.Fatal("unknown provider accepted excessive history")
	}
}

func TestDeepSeekFlashRequests(t *testing.T) {
	for _, key := range []string{"LLM_MODEL", "DEEPSEEK_MODEL", "LLM_API_KEY", "LLM_BASE_URL", "DEEPSEEK_BASE_URL"} {
		t.Setenv(key, "")
	}
	t.Setenv("DEEPSEEK_API_KEY", "test-key")
	cfg := LoadLLMConfigFromEnv()
	client := NewLLMClientWithHTTPClient(cfg, &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if r.URL.String() != "https://api.deepseek.com/chat/completions" || r.Header.Get("Authorization") != "Bearer test-key" || r.Method != "POST" {
			t.Fatal("unexpected DeepSeek request")
		}
		var req struct {
			Model    string                `json:"model"`
			Thinking struct{ Type string } `json:"thinking"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Model != "deepseek-flash" || req.Thinking.Type != "disabled" {
			t.Fatalf("unexpected model options: %+v", req)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"choices":[{"message":{"content":"{\"action\":\"turn_on\"}"}}]}`))}, nil
	})})
	if res := client.Probe(context.Background()); !res.OK {
		t.Fatal(res.Detail)
	}
	if intent, err := client.ParseUtterance(context.Background(), "开灯"); err != nil || intent.Action != "turn_on" {
		t.Fatalf("parse failed: %v", err)
	}
}

func TestCustomModelProbeRejectsEmptyCompletion(t *testing.T) {
	client := NewLLMClientWithHTTPClient(LLMConfig{APIKey: "test-key", Model: "custom", BaseURL: "https://llm.invalid"}, &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		body, err := io.ReadAll(r.Body)
		if err != nil || strings.Contains(string(body), `"thinking"`) {
			t.Fatal("unexpected vendor option")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"choices":[]}`))}, nil
	})})
	if result := client.Probe(context.Background()); result.OK || result.StatusCode != 200 {
		t.Fatal(result)
	}
}
