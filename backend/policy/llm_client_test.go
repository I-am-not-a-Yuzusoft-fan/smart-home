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

func TestParseUtteranceWithHistorySendsAtMostFiveUserInputs(t *testing.T) {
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

	if len(got.Messages) != 6 {
		t.Fatalf("expected system prompt plus five user inputs, got %d messages", len(got.Messages))
	}
	if got.Messages[1].Content != "turn-2" || got.Messages[5].Content != "current" {
		t.Fatalf("expected latest four prior inputs and current input, got %#v", got.Messages)
	}
}
