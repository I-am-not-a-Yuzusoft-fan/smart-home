package policy

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestToolRoutingContracts(t *testing.T) {
	const call = `{"type":"function","id":"f1","function":{"name":"task_result","arguments":"{\"index\":2}"}}`
	for _, model := range []string{DefaultLLMModel, "deepseek-v4-pro", "gpt-4.1-mini", "gpt-4.1", "gemini-3.1-flash-lite", "gemini-3.5-flash-lite"} {
		t.Run(model, func(t *testing.T) {
			var response string
			offer := []ModelFunction{{Name: "task_result", Description: "查询执行回执", Parameters: map[string]any{"type": "object", "properties": map[string]any{"index": map[string]any{"type": "integer"}}}}}
			client := NewLLMClientWithHTTPClient(OfficialModel(model, "sample"), &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				body, _ := io.ReadAll(r.Body)
				var in struct {
					Model string
					Max   int `json:"max_tokens"`
					Tools []struct {
						Type     string
						Function ModelFunction
					}
					Response any    `json:"response_format"`
					Choice   string `json:"tool_choice"`
					Parallel *bool  `json:"parallel_tool_calls"`
				}
				if json.Unmarshal(body, &in) != nil || in.Model != model || in.Max <= 0 || in.Max > 2048 || len(in.Tools) != 1 || in.Tools[0].Function.Name != "task_result" || in.Response != nil || in.Choice != "auto" || (ModelProvider(model) == "openai") != (in.Parallel != nil) || in.Parallel != nil && *in.Parallel {
					t.Fatal("invalid native tool declaration")
				}
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"choices":[{"message":` + response + `}]}`))}, nil
			})})
			for _, tc := range []struct{ message, want string }{
				{`{"content":null,"tool_calls":[` + call + `]}`, `"tool":"task_result"`},
				{`{"content":"还想核对哪项任务？"}`, `"tool":"reply"`},
				{`{"content":"{\"tool\":\"reply\",\"text\":\"你好\"}"}`, `"text":"你好"`},
				{`{"content":"已操作","tool_calls":[` + call + `]}`, ""},
				{`{"tool_calls":[` + call + "," + call + `]}`, ""},
				{`{"tool_calls":[` + strings.Replace(call, "task_result", "switch", 1) + `]}`, ""},
				{`{"tool_calls":[` + strings.Replace(call, `\"index\":2`, `\"index\":2,\"tool\":\"switch\"`, 1) + `]}`, ""},
				{`{"tool_calls":[` + strings.Replace(call, `\"index\":2`, `\"index\":2,\"Index\":3`, 1) + `]}`, ""},
				{`{"tool_calls":[` + strings.Replace(call, `\"index\":2`, `\"itemId\":\"bad\"`, 1) + `]}`, ""},
				{`{"content":"{\"tool\":\"read\","}`, ""},
			} {
				response = tc.message
				out, err := client.CompleteWithTools(context.Background(), "system", "question", offer)
				if tc.want == "" {
					if !errors.Is(err, ErrModelFormat) || len(out) > 0 {
						t.Errorf("ambiguous or invalid call reached application: %s %v", out, err)
					}
				} else if err != nil || !strings.Contains(string(out), tc.want) {
					t.Fatalf("missing binding %s %v", out, err)
				}
			}
		})
	}
}

func TestNativeTransportRequiresOfficialRoute(t *testing.T) {
	c := NewLLMClientWithHTTPClient(LLMConfig{Model: DefaultLLMModel, BaseURL: "https://invalid.test", APIKey: "spec"}, &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) { t.Fatal("unexpected transport"); return nil, nil })})
	if _, err := c.CompleteWithTools(context.Background(), "", "", []ModelFunction{{Name: "read"}}); err == nil {
		t.Fatal("custom route opted in")
	}
}
