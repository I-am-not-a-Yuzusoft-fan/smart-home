package policy

import "strings"

// The client can select a model ID, never a host. Only deployment settings
// may specify a separate OpenAI-compatible endpoint (including a local one).
func ModelProvider(model string) string {
	switch model {
	case DefaultLLMModel, "deepseek-v4-pro":
		return "deepseek"
	case "gpt-4.1-mini", "gpt-4.1":
		return "openai"
	case "gemini-3.1-flash-lite", "gemini-3.5-flash-lite":
		return "gemini"
	}
	return ""
}

func OfficialModel(model, key string) LLMConfig {
	c := LLMConfig{Model: model, APIKey: key}
	switch ModelProvider(model) {
	case "deepseek":
		c.BaseURL = "https://api.deepseek.com"
	case "openai":
		c.BaseURL = "https://api.openai.com/v1"
	case "gemini":
		c.BaseURL = "https://generativelanguage.googleapis.com/v1beta/openai"
	default:
		return LLMConfig{}
	}
	return c
}
func (c *LLMClient) Provider() string {
	if c == nil {
		return ""
	}
	if name := ModelProvider(c.cfg.Model); name != "" && strings.TrimRight(c.cfg.BaseURL, "/") == OfficialModel(c.cfg.Model, "").BaseURL {
		return name
	}
	return "custom"
}
func (c *LLMClient) Vision() bool {
	return c.Provider() == "openai" || c.Provider() == "gemini"
}

// SelectVersion keeps the original transport and key within their provider.
// Custom endpoints are pinned to the exact model chosen by the operator.
func (c *LLMClient) SelectVersion(provider, model string) *LLMClient {
	if !c.Configured() || provider != c.Provider() || (model != c.Model() && ModelProvider(model) != provider) {
		return nil
	}
	clone := *c
	clone.cfg.Model = model
	return &clone
}
