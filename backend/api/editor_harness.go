package api

import (
	"encoding/json"
	"net/http"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
)

// Omitted fields keep the ordinary chat path. In particular, explicitly
// empty or null feedback must never turn a read-only request into an edit.
func decodeButlerParse(w http.ResponseWriter, r *http.Request, req *butlerParseRequest, limit int64) bool {
	wire := struct {
		*butlerParseRequest
		FocusItem    json.RawMessage `json:"focusItem"`
		ToolFeedback json.RawMessage `json:"toolFeedback"`
	}{butlerParseRequest: req}
	if !decodeBoundedJSON(w, r, &wire, limit) {
		return false
	}
	if wire.FocusItem != nil && (json.Unmarshal(wire.FocusItem, &req.FocusItem) != nil || req.FocusItem < 1) {
		writeError(w, 400, gen.VALIDATIONFAILED, "焦点物品必须使用本轮画布中从 1 开始的序号。")
		return false
	}
	if wire.ToolFeedback != nil && (req.CanvasImageConsent || req.CanvasImage != "" || json.Unmarshal(wire.ToolFeedback, &req.ToolFeedback) != nil || !validToolFeedback(req.ToolFeedback)) {
		writeError(w, 400, gen.VALIDATIONFAILED, "请单独提供不含敏感信息的校验说明，最多 400 字。")
		return false
	}
	return true
}

// The browser supplies a short user-facing validation message, never a raw
// API response, diagnostic dump, request identifier or device credential.
var privateToolInput = regexp.MustCompile(`(?i)(?:[a-z][a-z0-9+.-]*://|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|\b(?:bearer\s+|sk-[a-z0-9_-]{12,}|[a-z0-9_-]{32,}\b)|(?:api[_ -]?key|password|token|secret|cookie|authorization|密钥|密码)\s*["']?\s*[:=：])`)

func validToolFeedback(text string) bool {
	return utf8.RuneCountInString(text) <= 400 && strings.TrimSpace(text) != "" &&
		!strings.ContainsFunc(text, unicode.IsControl) && !privateToolInput.MatchString(text)
}

// A rejected tool call cannot acquire a success receipt through a second
// model response, including when the original utterance was a question.
var negativeReceipt = regexp.MustCompile(`(?i)(?:未|没|没有|未能|无法)(?:成功|完成)|\b(?:not|never) (?:moved|saved|rotated|deleted)\b`)
var falseReceipt = regexp.MustCompile(`(?i)成功|(?:已|我把|我将|帮你|为您)[^，。；！？、\n]{0,30}(?:执行|修改|改动|更新|移动|移到|移至|摆放|放在|放到|添加|新增|调整|旋转|开灯|关灯|打开|关闭|关掉|保存|删除|完成|撤回)|(?:移到|摆到|放到|旋转|调整|执行|修改|保存|删除|关掉|打开|关闭)了|\b(?:done|successfully|moved|saved|rotated|deleted)\b`)

func explanationReply(text string) string {
	text = strings.TrimSpace(text)
	claim := negativeReceipt.ReplaceAllString(text, "")
	if completionClaim.MatchString(claim) || falseReceipt.MatchString(claim) {
		return "本次没有改动画布或设备。请核对目标和位置后再试。"
	}
	return text
}
