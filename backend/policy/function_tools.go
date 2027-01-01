package policy

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
)

// ModelFunction describes one currently granted capability. This transport
// only returns proposals. It has neither handlers nor permission to execute.
type ModelFunction struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	Parameters  map[string]any `json:"parameters"`
}
type proposedFunction struct {
	Type     string `json:"type"`
	Function struct {
		Name      string `json:"name"`
		Arguments string `json:"arguments"`
	} `json:"function"`
}

// Use the common Chat Completions subset for official providers. Custom
// endpoints stay on their configured JSON contract. Never change host or
// retry by switching provider.
func (c *LLMClient) CompleteWithTools(ctx context.Context, system, task string, functions []ModelFunction) (json.RawMessage, error) {
	if !c.Configured() || c.Provider() == "custom" || len(functions) == 0 {
		return nil, errors.New("LLM_TOOLS_UNAVAILABLE")
	}
	tools := make([]any, 0, len(functions))
	for _, f := range functions {
		tools = append(tools, map[string]any{"type": "function", "function": f})
	}
	request := map[string]any{"model": c.Model(), "max_tokens": 1536, "messages": []chatMessage{{Role: "system", Content: system}, {Role: "user", Content: task}}, "tools": tools, "tool_choice": "auto"}
	if c.Provider() == "openai" {
		request["parallel_tool_calls"] = false
	}
	if thinking := c.thinkingMode(); thinking != nil {
		request["thinking"] = thinking
	}
	raw, err := json.Marshal(request)
	if err != nil {
		return nil, err
	}
	result, err := c.completeUsing(ctx, raw, functions)
	if err != nil {
		return nil, err
	}
	return json.RawMessage(result), nil
}

func normalizeProposal(response chatResponse, offered []ModelFunction) (string, error) {
	if len(response.Choices) != 1 {
		return "", ErrModelFormat
	}
	choice := response.Choices[0]
	if choice.FinishReason == "length" || choice.FinishReason == "content_filter" {
		return "", ErrModelFormat
	}
	calls := choice.Message.ToolCalls
	body := strings.TrimSpace(choice.Message.Content)
	if len(calls) == 0 {
		if body == "" {
			return "", ErrBlankContent
		}
		if len(body) > 48<<10 {
			return "", ErrModelFormat
		}
		// Preserve compatible JSON envelopes for the same strict domain parser.
		// An ordinary conversational response can only be a reply.
		if strings.HasPrefix(body, "{") || strings.HasPrefix(body, "[") || strings.HasPrefix(body, "```") {
			if !uniqueObject(body) {
				return "", ErrModelFormat
			}
			return body, nil
		}
		out, err := json.Marshal(map[string]string{"tool": "reply", "text": body})
		return string(out), err
	}
	if body != "" || len(calls) != 1 || calls[0].Type != "function" {
		return "", ErrModelFormat
	}
	call := calls[0].Function
	for _, f := range offered {
		if f.Name != call.Name {
			continue
		}
		var args map[string]json.RawMessage
		if !uniqueObject(call.Arguments) || json.Unmarshal([]byte(call.Arguments), &args) != nil {
			return "", ErrModelFormat
		}
		props, _ := f.Parameters["properties"].(map[string]any)
		for key := range args {
			if _, ok := props[key]; !ok || strings.EqualFold(key, "tool") {
				return "", ErrModelFormat
			}
		}
		args["tool"], _ = json.Marshal(f.Name)
		result, err := json.Marshal(args)
		return string(result), err
	}
	return "", ErrModelFormat
}

// Go's JSON decoder normally accepts repeated keys and case-insensitive
// matches. Never pick the first or last when a device, value or nested step
// can be read two ways. Bound both total size and nesting before decoding.
func uniqueObject(raw string) bool {
	if len(raw) > 48<<10 || !strings.HasPrefix(strings.TrimSpace(raw), "{") || !json.Valid([]byte(raw)) {
		return false
	}
	d := json.NewDecoder(strings.NewReader(raw))
	return uniqueFields(d, 0)
}
func uniqueFields(d *json.Decoder, depth int) bool {
	if depth > 16 {
		return false
	}
	token, err := d.Token()
	if err != nil {
		return false
	}
	if _, container := token.(json.Delim); !container {
		return true
	}
	seen := map[string]bool{}
	for d.More() {
		if token == json.Delim('{') {
			field, err := d.Token()
			name, ok := field.(string)
			name = strings.ToLower(name)
			if err != nil || !ok || seen[name] {
				return false
			}
			seen[name] = true
		}
		if !uniqueFields(d, depth+1) {
			return false
		}
	}
	_, err = d.Token()
	return err == nil
}
