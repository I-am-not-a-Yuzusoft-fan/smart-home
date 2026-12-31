package policy

import "encoding/json"

// MaxHistoryTurns bounds per-turn overhead independently of text size.
const MaxHistoryTurns = 2048

// ConversationBudget returns the context window and replay budget.
// Published context/input limits are tokens. Count each serialized UTF-8
// byte against one token as a conservative, local sizing estimate. Keep room
// for the system message, current request, canvas/image, tool I/O and answer.
// We never send a second copy to the provider just to count tokens.
func ConversationBudget(provider, model string) (window, history int) {
	if provider == ModelProvider(model) {
		switch provider {
		case "deepseek":
			window = 1_000_000
		case "openai":
			window = 1_047_576
		case "gemini":
			window = 1_048_576
		}
	}
	if window == 0 {
		return 0, 32 << 10
	}
	return window, window - (128 << 10)
}

// HistorySize counts whole exchanges and reserves message overhead.
func HistorySize[T any](provider, model string, history []T) (bytes int, ok bool) {
	if len(history) == 0 {
		return 0, true
	}
	if len(history) > MaxHistoryTurns {
		return 0, false
	}
	b, err := json.Marshal(history)
	_, limit := ConversationBudget(provider, model)
	return len(b), err == nil && len(b)+32*len(history) <= limit
}
