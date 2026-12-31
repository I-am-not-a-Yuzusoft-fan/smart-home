package api

// Keep input allocation bounded on the micro deployment. These two endpoints
// accept a larger body solely for the separately checked text history.
const (
	maxChatBody     = 1280 << 10
	maxDotTurnRunes = 1600 // 500 user + 1000 assistant plus delimiters
)
