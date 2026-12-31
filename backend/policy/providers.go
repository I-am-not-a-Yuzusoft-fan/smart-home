package policy

import (
	"slices"
	"strings"
)

// Keep supported versions, provider binding and image consent capabilities
// in a single catalog. Never infer vision for a custom endpoint by model ID.
var supportedModels = []struct {
	model, provider string
	vision          bool
}{
	{DefaultLLMModel, "deepseek", true},
	{"deepseek-v4-pro", "deepseek", false},
	{"gpt-4.1-mini", "openai", true},
	{"gpt-4.1", "openai", true},
	{"gemini-3.1-flash-lite", "gemini", true},
	{"gemini-3.5-flash-lite", "gemini", true},
}

func ModelProvider(model string) string {
	for _, v := range supportedModels {
		if v.model == model {
			return v.provider
		}
	}
	return ""
}

func VisionModels(provider string) []string {
	models := []string{}
	for _, v := range supportedModels {
		if v.provider == provider && v.vision {
			models = append(models, v.model)
		}
	}
	return models
}

// Clients can select a model ID, never a host.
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
	return c != nil && slices.Contains(VisionModels(c.Provider()), c.Model())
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
