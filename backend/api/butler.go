package api

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"reflect"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/homeharness"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/policy"
	itemstore "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

// ButlerStore 是 E4 习惯挖掘与已忽略建议的数据层接缝。
type ButlerStore interface {
	ListRecentOkCommands(ctx context.Context, days int) ([]itemstore.ButlerCommandRow, error)
	ListDismissedSuggestions(ctx context.Context, userID uuid.UUID) (map[string]bool, error)
	DismissSuggestion(ctx context.Context, userID uuid.UUID, key string) error
}

// butlerSessionStore 在内存中按用户保存最近指代上下文（FR-9.1 / FR-9.2）。
type butlerSessionStore struct {
	mu             sync.RWMutex
	contexts       map[string]policy.SessionContext
	contextUpdated map[string]time.Time
	turns          map[string][]butlerTurn
	deletions      map[string]pendingDeletion
}

const (
	butlerSessionTTL    = 30 * time.Minute
	maxButlerSessions   = 1024
	maxPendingDeletions = 256
)

type butlerTurn struct {
	utterance       string
	externalConsent bool
	at              time.Time
}
type pendingDeletion struct {
	userID  uuid.UUID
	itemIDs []uuid.UUID
	modeIDs []uuid.UUID
	target  string
	expires time.Time
}

func newButlerSessionStore() *butlerSessionStore {
	return &butlerSessionStore{
		contexts:       make(map[string]policy.SessionContext),
		contextUpdated: make(map[string]time.Time),
		turns:          make(map[string][]butlerTurn),
		deletions:      make(map[string]pendingDeletion),
	}
}

func butlerSessionKey(userID uuid.UUID, conversationID string) string {
	return userID.String() + ":" + conversationID
}

func (b *butlerSessionStore) cleanupExpiredLocked(now time.Time) {
	cutoff := now.Add(-butlerSessionTTL)
	for key, turns := range b.turns {
		fresh := make([]butlerTurn, 0, len(turns))
		for _, turn := range turns {
			if turn.at.After(cutoff) {
				fresh = append(fresh, turn)
			}
		}
		clear(turns)
		if len(fresh) == 0 {
			delete(b.turns, key)
		} else {
			b.turns[key] = fresh
		}
	}
	for key, updated := range b.contextUpdated {
		if !updated.After(cutoff) {
			delete(b.contexts, key)
			delete(b.contextUpdated, key)
		}
	}
	for token, op := range b.deletions {
		if !now.Before(op.expires) {
			delete(b.deletions, token)
		}
	}
	b.limitSessionsLocked()
}

func (b *butlerSessionStore) cleanupExpired() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.cleanupExpiredLocked(time.Now())
}

func (b *butlerSessionStore) limitSessionsLocked() {
	for {
		keys := make(map[string]struct{}, len(b.turns)+len(b.contextUpdated))
		for key := range b.turns {
			keys[key] = struct{}{}
		}
		for key := range b.contextUpdated {
			keys[key] = struct{}{}
		}
		if len(keys) <= maxButlerSessions {
			return
		}
		var oldestKey string
		var oldest time.Time
		for key := range keys {
			last := b.contextUpdated[key]
			turns := b.turns[key]
			if len(turns) > 0 && turns[len(turns)-1].at.After(last) {
				last = turns[len(turns)-1].at
			}
			if oldestKey == "" || last.Before(oldest) {
				oldestKey, oldest = key, last
			}
		}
		clear(b.turns[oldestKey])
		delete(b.turns, oldestKey)
		delete(b.contexts, oldestKey)
		delete(b.contextUpdated, oldestKey)
	}
}

func (b *butlerSessionStore) history(userID uuid.UUID, conversationID string) []string {
	return b.historyFiltered(userID, conversationID, false)
}

func (b *butlerSessionStore) historyForExternalLLM(userID uuid.UUID, conversationID string) []string {
	return b.historyFiltered(userID, conversationID, true)
}

func (b *butlerSessionStore) historyFiltered(userID uuid.UUID, conversationID string, externalOnly bool) []string {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.cleanupExpiredLocked(time.Now())
	key := butlerSessionKey(userID, conversationID)
	turns := b.turns[key]
	matched := make([]string, 0, len(turns))
	for _, turn := range turns {
		if externalOnly && !turn.externalConsent {
			continue
		}
		matched = append(matched, turn.utterance)
	}
	start := 0
	if len(matched) > 5 {
		start = len(matched) - 5
	}
	return matched[start:]
}

func (b *butlerSessionStore) appendTurn(userID uuid.UUID, conversationID, utterance string, externalConsent bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.cleanupExpiredLocked(time.Now())
	key := butlerSessionKey(userID, conversationID)
	turns := append(b.turns[key], butlerTurn{utterance: utterance, externalConsent: externalConsent, at: time.Now()})
	if len(turns) > 5 {
		copy(turns, turns[len(turns)-5:])
		clear(turns[5:])
		turns = turns[:5]
	}
	b.turns[key] = turns
	b.limitSessionsLocked()
}

func (b *butlerSessionStore) stageDeletion(op pendingDeletion) string {
	token := uuid.NewString()
	b.mu.Lock()
	defer b.mu.Unlock()
	b.cleanupExpiredLocked(time.Now())
	if len(b.deletions) >= maxPendingDeletions {
		var oldestToken string
		var oldestExpiry time.Time
		for existing, pending := range b.deletions {
			if oldestToken == "" || pending.expires.Before(oldestExpiry) {
				oldestToken, oldestExpiry = existing, pending.expires
			}
		}
		delete(b.deletions, oldestToken)
	}
	b.deletions[token] = op
	return token
}

func (b *butlerSessionStore) takeDeletion(token string, userID uuid.UUID) (pendingDeletion, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.cleanupExpiredLocked(time.Now())
	op, ok := b.deletions[token]
	if !ok {
		return pendingDeletion{}, false
	}
	if !time.Now().Before(op.expires) {
		delete(b.deletions, token)
		return pendingDeletion{}, false
	}
	if op.userID != userID {
		// 他人持 token 尝试越权消费时不得销毁原发起人的令牌
		return pendingDeletion{}, false
	}
	delete(b.deletions, token)
	return op, true
}

func (b *butlerSessionStore) get(userID uuid.UUID, conversationID string) policy.SessionContext {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.cleanupExpiredLocked(time.Now())
	key := butlerSessionKey(userID, conversationID)
	return b.contexts[key]
}

func (b *butlerSessionStore) updateContext(userID uuid.UUID, conversationID string, ctx policy.SessionContext) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.cleanupExpiredLocked(time.Now())
	key := butlerSessionKey(userID, conversationID)
	b.contexts[key] = ctx
	b.contextUpdated[key] = time.Now()
	b.limitSessionsLocked()
}

// ProbeButler 非破坏性检测外部 LLM（DeepSeek / OpenAI 兼容）连通性。
func (s *Server) ProbeButler(w http.ResponseWriter, r *http.Request, params gen.ProbeButlerParams) {
	llm, err := s.selectedModel(r, r.URL.Query().Get("provider"), r.URL.Query().Get("model"), params.Personal)
	if err != nil {
		writeError(w, 409, gen.CONFLICT, "模型配置已变化，请重新选择")
		return
	}
	if llm == nil {
		writeJSON(w, http.StatusOK, policy.ProbeResult{
			OK:         false,
			Configured: false,
			Model:      policy.DefaultLLMModel,
			Detail:     "未启用外部 LLM 客户端，当前自动使用本地关键词降级解析器",
		})
		return
	}
	if llm.Configured() && !s.externalBudget(w, r) {
		return
	}
	res := llm.Probe(r.Context())
	writeJSON(w, http.StatusOK, res)
}

type butlerParseRequest struct {
	PlacementContext   *placementContext `json:"placementContext,omitempty"`
	FocusItem          int               `json:"focusItem,omitempty"`
	ToolFeedback       string            `json:"toolFeedback,omitempty"`
	CanvasImage        string            `json:"canvasImage,omitempty"`
	CanvasImageConsent bool              `json:"canvasImageConsent,omitempty"`
	FullEditor         bool              `json:"fullEditor,omitempty"`
	Canvas             *gen.EditorCanvas `json:"canvas,omitempty"`
	Direct             bool              `json:"direct,omitempty"`
	ShareDevices       bool              `json:"shareDevices,omitempty"`
	ExpectedPersonal   *bool             `json:"expectedPersonal,omitempty"`
	History            []policy.ChatTurn `json:"history,omitempty"`
	Utterance          string            `json:"utterance"`
	ConversationID     string            `json:"conversationId"`
	ExpectedProvider   string            `json:"expectedProvider,omitempty"`
	ExpectedModel      string            `json:"expectedModel,omitempty"`
	AllowExternalLLM   bool              `json:"allowExternalLLM,omitempty"`
	ForceFallback      bool              `json:"forceFallback,omitempty"`
	ClarifyItemID      string            `json:"clarifyItemId,omitempty"`
}

// ParseButler 解析当前自然语言输入并完成本地白名单校验、指代消解、歧义反问与高危判定。
// 直聊单独分流。普通指令逐句授权，澄清与受限账号仅在本服务解析。
func (s *Server) ParseButler(w http.ResponseWriter, r *http.Request) {
	var req butlerParseRequest
	// The optional, separately consented JPEG can use at most 180 KiB.
	const maxBody = 320 << 10
	reader := &io.LimitedReader{R: r.Body, N: maxBody + 1}
	r.Body = struct {
		io.Reader
		io.Closer
	}{reader, r.Body}
	if !decodeButlerParse(w, r, &req, maxBody) {
		return
	}
	if (maxBody+1-reader.N)-int64(len(req.CanvasImage)) > 128<<10 {
		writeError(w, http.StatusRequestEntityTooLarge, gen.VALIDATIONFAILED, "请求内容过大，请减少附带内容后再试。")
		return
	}
	if (req.CanvasImage != "") != req.CanvasImageConsent || req.CanvasImageConsent && (!req.Direct || !req.FullEditor || len(req.CanvasImage) > 180<<10) {
		writeError(w, 403, gen.FORBIDDEN, "需要单独确认这次画布复核，未发送图片。")
		return
	}
	utterance := strings.TrimSpace(req.Utterance)
	if utterance == "" {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "请输入自然语言指令")
		return
	}
	if !req.Direct && len([]rune(utterance)) > 200 {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "单句指令不能超过 200 个字符")
		return
	}

	acct, ok := AccountFrom(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, gen.UNAUTHENTICATED, "未登录")
		return
	}
	if req.FullEditor && (req.Canvas == nil || !req.ShareDevices) || (req.FocusItem != 0 || req.ToolFeedback != "" || req.PlacementContext != nil) && !req.FullEditor {
		writeError(w, 403, gen.FORBIDDEN, "本次请求缺少完整的画布授权。")
		return
	}
	if req.Canvas != nil && (!req.Direct || acct.Role != "admin" || !agentEnabled()) {
		writeError(w, 403, gen.FORBIDDEN, "仅允许管理员在全程 AI 中共享当前户型。")
		return
	}
	if !validCanvas(req.Canvas) {
		writeError(w, 400, gen.VALIDATIONFAILED, "画布无效或过大，请取消共享后重试。")
		return
	}
	if !req.PlacementContext.valid(req.FocusItem, req.Canvas) || req.FocusItem != 0 && (req.Canvas.Items == nil || req.FocusItem > len(*req.Canvas.Items)) {
		writeError(w, 400, gen.VALIDATIONFAILED, "当前画布没有对应的焦点物品。")
		return
	}
	userID := uuid.UUID(acct.ID)
	conversationID := strings.TrimSpace(req.ConversationID)
	if conversationID == "" {
		conversationID = "default"
	}
	if len(conversationID) > 80 {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "conversationId 无效")
		return
	}
	if homeharness.Withdrawn(utterance) {
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, 200, noActions("answer", homeharness.WithdrawReply))
		return
	}
	if req.Direct {
		req.Utterance = utterance
		s.directChat(w, r, acct, scopedConversation(r.Context(), acct, conversationID), req)
		return
	}
	devices, err := s.getButlerWhitelist(r.Context())
	if err != nil {
		s.log.ErrorContext(r.Context(), "构建管家设备白名单失败", "err", err)
		writeError(w, http.StatusInternalServerError, gen.INTERNAL, "读取本地设备列表失败")
		return
	}

	conversationID = scopedConversation(r.Context(), acct, conversationID)
	if ambiguousRooms(utterance, devices) {
		writeJSON(w, 200, noActions("clarify", "涉及多个房间或重名房间，请只选一个目标，必要时在设备面板逐项核对。"))
		return
	}
	if answer, ok := s.temperatureQuery(r.Context(), utterance, devices, acct); ok {
		writeJSON(w, 200, answer)
		return
	}
	single, exactSwitch := singleNamedSwitch(utterance, devices)
	if !exactSwitch && needsClarification(utterance) {
		writeJSON(w, 200, noActions("clarify", "请直接说出房间、设备和一个要执行的动作。排除、否定、疑问、延时和当前位置都需要先明确范围。"))
		return
	}
	// 桌面操作不能借用“打开”“删除”等家居动词，也不写入后续指代上下文；结合实时白名单放行自定义设备名。
	if policy.IsDesktopRequestWithDevices(utterance, devices) {
		writeJSON(w, http.StatusOK, policy.IntentResolution{
			Status: "rejected", Source: "keyword-fallback", Emotion: policy.EmotionConfused,
			Actions: []policy.PlannedAction{}, Reply: "我只能控制智能家居设备和场景，无法操作电脑或应用。",
		})
		return
	}
	externalConsent := !exactSwitch && req.AllowExternalLLM && !req.ForceFallback && !acct.Policy.Restricted && strings.TrimSpace(req.ClarifyItemID) == ""
	defer s.butlerSessions.appendTurn(userID, conversationID, utterance, externalConsent)

	parsed := single
	source := "keyword-fallback"
	parsedOK := exactSwitch

	if externalConsent {
		llm, err := s.selectedModel(r, req.ExpectedProvider, req.ExpectedModel, req.ExpectedPersonal)
		if err != nil {
			writeError(w, 409, gen.CONFLICT, "模型设置已更改，请重新确认外发。")
			return
		}
		if llm.Configured() {
			if !s.externalBudget(w, r) {
				return
			}
			if p, err := privateIntent(r.Context(), llm, utterance, devices); err == nil {
				parsed = p
				source = llm.Provider()
				parsedOK = true
			} else {
				s.log.InfoContext(r.Context(), "外部 LLM 解析失败，已自动降级至本地关键词解析")
			}
		}
	}

	if !parsedOK {
		if p, ok := policy.KeywordParseWithDevices(utterance, devices); ok {
			parsed = p
			source = "keyword-fallback"
			parsedOK = true
		}
	}

	if !parsedOK {
		writeJSON(w, http.StatusOK, policy.IntentResolution{
			Status:  "unparseable",
			Source:  source,
			Actions: make([]policy.PlannedAction, 0),
			Emotion: policy.EmotionConfused,
			Reply:   "抱歉，我没太理解这句话。你可以试试下面这些说法：",
			Examples: []string{
				"把客厅空调调到 26 度",
				"打开客厅主灯",
				"书房台灯亮度调到 70%",
				"客厅电视音量调到 32%",
				"把卧室窗帘拉上",
			},
		})
		return
	}

	// 若用户从歧义候选列表点选了明确设备，缩小本地匹配集到该单台设备
	targetDevices := devices
	if s.db() != nil && parsed.Room != "" && parsed.Room != "__THIS_ROOM__" {
		targetDevices = nil
		for _, d := range devices {
			if d.RoomName == parsed.Room {
				targetDevices = append(targetDevices, d)
			}
		}
		if len(targetDevices) == 0 {
			writeJSON(w, 200, noActions("clarify", "未匹配到这个房间中的授权设备，请核对房间名称。"))
			return
		}
	}
	if cid := strings.TrimSpace(req.ClarifyItemID); cid != "" {
		if exactSwitch && cid != single.ItemIDs[0] {
			writeJSON(w, 200, noActions("clarify", "限定名称与所选设备不一致，请重新核对。"))
			return
		}
		filtered := make([]policy.DeviceSnapshot, 0, 1)
		for _, d := range targetDevices {
			if d.ID == cid {
				parsed.ItemIDs = nil
				filtered = append(filtered, d)
				parsed.Room = d.RoomName
				parsed.Device = d.Name
				break
			}
		}
		if len(filtered) == 0 {
			writeJSON(w, 200, noActions("clarify", "所选设备已变化，请重新选择。"))
			return
		}
		targetDevices = filtered
	}

	userCtx := s.butlerSessions.get(userID, conversationID)
	if parsed.Action == "delete" {
		if s.db() != nil || !s.options.Demo {
			writeJSON(w, 200, noActions("rejected", "请管理员在设备或场景页面逐项核对后删除。"))
			return
		}
		if acct.Role != "admin" {
			writeJSON(w, http.StatusOK, policy.IntentResolution{
				Status:  "rejected",
				Source:  source,
				Intent:  parsed,
				Actions: []policy.PlannedAction{},
				Emotion: policy.EmotionDispleased,
				Reply:   "删除设备或场景需要管理员权限。",
			})
			return
		}
		if strings.Contains(utterance, "场景") || strings.Contains(utterance, "模式") {
			if s.modes == nil {
				writeError(w, http.StatusServiceUnavailable, gen.INTERNAL, "场景服务未就绪")
				return
			}
			modes, err := s.modes.ListModes(r.Context())
			if err != nil {
				writeError(w, http.StatusInternalServerError, gen.INTERNAL, "读取场景列表失败")
				return
			}
			var matchID uuid.UUID
			matchName := ""
			for _, mode := range modes {
				if strings.Contains(utterance, mode.Name) {
					if matchName != "" {
						matchName = ""
						break
					}
					matchName = mode.Name
					matchID = uuid.UUID(mode.ID.Bytes)
				}
			}
			if matchName == "" {
				writeJSON(w, http.StatusOK, policy.ResolveIntent(parsed, source, targetDevices, userCtx))
				return
			}
			token := s.butlerSessions.stageDeletion(pendingDeletion{userID: userID, modeIDs: []uuid.UUID{matchID}, target: matchName + "场景", expires: time.Now().Add(5 * time.Minute)})
			writeJSON(w, http.StatusOK, policy.IntentResolution{Status: "confirm", Source: source, Intent: parsed, Actions: []policy.PlannedAction{}, HighRisk: true, HighRiskReason: "删除场景不可撤销，请再次确认。", Emotion: policy.EmotionSurprised, Reply: "即将删除「" + matchName + "」场景。确认后立即执行。", DangerousOperation: &policy.DangerousOperation{Token: token, Target: matchName + "场景", Count: 1}})
			return
		}
		wantRoom := strings.TrimSpace(parsed.Room)
		matches := policy.MatchDevices(targetDevices, wantRoom, parsed.Device, parsed.Batch)
		if len(matches) == 0 || (!parsed.Batch && len(matches) != 1) {
			resolution := policy.ResolveIntent(parsed, source, targetDevices, userCtx)
			writeJSON(w, http.StatusOK, resolution)
			return
		}
		ids := make([]uuid.UUID, 0, len(matches))
		for _, match := range matches {
			id, err := uuid.Parse(match.ID)
			if err == nil {
				ids = append(ids, id)
			}
		}
		if len(ids) != len(matches) {
			writeError(w, http.StatusInternalServerError, gen.INTERNAL, "删除目标 ID 无效")
			return
		}
		target := matches[0].Name
		if parsed.Batch {
			target = parsed.Room + "设备"
		}
		token := s.butlerSessions.stageDeletion(pendingDeletion{userID: userID, itemIDs: ids, target: target, expires: time.Now().Add(5 * time.Minute)})
		writeJSON(w, http.StatusOK, policy.IntentResolution{Status: "confirm", Source: source, Intent: parsed, Actions: []policy.PlannedAction{}, HighRisk: true, HighRiskReason: "删除操作不可撤销，请再次确认。", Emotion: policy.EmotionSurprised, Reply: fmt.Sprintf("即将删除%s（%d 个设备）。确认后立即执行。", target, len(ids)), DangerousOperation: &policy.DangerousOperation{Token: token, Target: target, Count: len(ids)}})
		return
	}
	resolution := policy.ResolveIntent(parsed, source, targetDevices, userCtx)
	if exactSwitch {
		if resolution.Status != "confirm" || len(resolution.Actions) != 1 || resolution.Actions[0].ItemID != single.ItemIDs[0] || resolution.Actions[0].CapabilityKey != "on" || resolution.Actions[0].Value != (single.Action == "turn_on") {
			writeJSON(w, 200, noActions("clarify", "无法确认唯一设备，请在面板核对。"))
			return
		}
		resolution.Reply += " 本次仅操作所列一台设备，其他设备保持原状。"
	}
	if resolution.Status != "confirm" {
		resolution.Actions = []policy.PlannedAction{}
	}
	if s.db() != nil && len(resolution.Actions) > 0 {
		token, err := s.stageActions(r.Context(), acct, resolution.Actions, conversationID)
		if err != nil {
			writeJSON(w, 200, noActions("rejected", "请核对房间、设备状态及当前权限，单次最多 12 台。门锁和插座请由管理员在设备面板确认。"))
			return
		}
		resolution.ConfirmationToken = token
	}
	writeJSON(w, http.StatusOK, resolution)
}

type butlerExecuteAction struct {
	ItemID        string `json:"itemId"`
	CapabilityKey string `json:"capabilityKey"`
	Value         any    `json:"value"`
}

type butlerExecuteRequest struct {
	ConfirmationToken string                `json:"confirmationToken,omitempty"`
	Actions           []butlerExecuteAction `json:"actions"`
	ConfirmedHighRisk bool                  `json:"confirmedHighRisk,omitempty"`
	ConversationID    string                `json:"conversationId"`
	DeleteToken       string                `json:"deleteToken,omitempty"`
}

type butlerExecuteItemResult struct {
	ItemID        string `json:"itemId"`
	CapabilityKey string `json:"capabilityKey"`
	Status        string `json:"status"` // ok | rejected
	Value         any    `json:"value,omitempty"`
	Error         string `json:"error,omitempty"`
}

type butlerExecuteResponse struct {
	Status  string                    `json:"status"` // ok | partial | rejected
	Emotion string                    `json:"emotion"`
	Reply   string                    `json:"reply"`
	Results []butlerExecuteItemResult `json:"results"`
}

// ExecuteButler 将用户确认后的规划指令逐条通过统一控制层入口 CommandHandler.Handle 下发。
func (s *Server) ExecuteButler(w http.ResponseWriter, r *http.Request) {
	var req butlerExecuteRequest
	if !decodeJSONBody(w, r, &req) {
		return
	}
	acct, ok := AccountFrom(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, gen.UNAUTHENTICATED, "未登录")
		return
	}
	userID := uuid.UUID(acct.ID)
	conversationID := strings.TrimSpace(req.ConversationID)
	if conversationID == "" {
		conversationID = "default"
	}
	if len(conversationID) > 80 {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "conversationId 无效")
		return
	}
	conversationID = scopedConversation(r.Context(), acct, conversationID)
	if strings.TrimSpace(req.DeleteToken) != "" {
		if s.db() != nil || !s.options.Demo {
			writeError(w, 403, gen.FORBIDDEN, "请在管理页面核对后删除")
			return
		}
		if !req.ConfirmedHighRisk {
			writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "删除操作必须经过二次确认")
			return
		}
		if acct.Role != "admin" {
			writeError(w, http.StatusForbidden, gen.FORBIDDEN, "只有管理员可以删除设备")
			return
		}
		op, valid := s.butlerSessions.takeDeletion(req.DeleteToken, userID)
		if !valid {
			writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "删除确认已过期或无效，请重新发起操作")
			return
		}
		deleted := 0
		for _, id := range op.modeIDs {
			if s.modes == nil {
				writeError(w, http.StatusServiceUnavailable, gen.INTERNAL, "场景服务未就绪")
				return
			}
			if err := s.modes.DeleteMode(r.Context(), id); err != nil {
				writeError(w, http.StatusConflict, gen.CONFLICT, "场景已变化，删除失败")
				return
			}
			deleted++
		}
		if len(op.itemIDs) > 0 {
			n, err := s.items.DeleteItems(r.Context(), op.itemIDs)
			if err != nil || n != int64(len(op.itemIDs)) {
				writeError(w, http.StatusConflict, gen.CONFLICT, "设备已变化，删除未能完成；未删除任何设备")
				return
			}
			s.invalidateButlerWhitelist()
			deleted += int(n)
		}
		reply := fmt.Sprintf("已删除%s（%d 个设备）。", op.target, deleted)
		if len(op.modeIDs) > 0 && len(op.itemIDs) == 0 {
			reply = fmt.Sprintf("已删除%s（%d 个场景）。", op.target, deleted)
		}
		writeJSON(w, http.StatusOK, butlerExecuteResponse{Status: "ok", Emotion: policy.EmotionSurprised, Reply: reply, Results: []butlerExecuteItemResult{}})
		return
	}
	if len(req.Actions) == 0 {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "待执行指令列表不能为空")
		return
	}
	if len(req.Actions) > 50 {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "单次批量执行指令不能超过 50 条")
		return
	}
	if len(req.Actions) >= 3 && !req.ConfirmedHighRisk {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "批量影响 3 台及以上设备属于高危操作，请完成二次确认后再执行")
		return
	}

	var reviewed []previewState
	if s.db() != nil {
		var err error
		reviewed, err = s.consumeActions(r.Context(), acct, req, conversationID)
		if err != nil {
			writeError(w, 409, gen.CONFLICT, errPreview.Error())
			return
		}
	}
	// 预先读取设备名称与房间名，用于执行成功后更新指代上下文
	devByID := make(map[string]policy.DeviceSnapshot)
	if snaps, err := s.getButlerWhitelist(r.Context()); err == nil {
		for _, d := range snaps {
			devByID[d.ID] = d
		}
	}

	results := make([]butlerExecuteItemResult, 0, len(req.Actions))
	okCount := 0
	var lastSuccess policy.SessionContext

	for i, act := range req.Actions {
		var expected *time.Time
		var check func(context.Context) error
		if reviewed != nil {
			check = func(ctx context.Context) error {
				_, fresh, err := s.previewState(ctx, acct, []butlerExecuteAction{act}, conversationID)
				if err != nil || len(fresh) != 1 || !reflect.DeepEqual(fresh[0], reviewed[i]) {
					return &control.CommandError{Code: "CONFLICT", Message: "确认后的设备或权限已变化，请重新核对"}
				}
				return nil
			}
			expected = &reviewed[i].UpdatedAt
		}
		itemUUID, err := uuid.Parse(act.ItemID)
		if err != nil {
			results = append(results, butlerExecuteItemResult{
				ItemID:        act.ItemID,
				CapabilityKey: act.CapabilityKey,
				Status:        "rejected",
				Error:         "设备 ID 格式无效",
			})
			continue
		}
		res, err := s.dispatchChecked(r.Context(), control.Command{
			RequestID:         uuid.New(),
			Source:            "automation",
			UserConfirmedAI:   true,
			ExpectedUpdatedAt: expected,
			BeforeDispatch:    check,
			ItemID:            itemUUID,
			CapabilityKey:     act.CapabilityKey,
			Value:             act.Value,
			CreatedBy:         userID,
		})
		if err != nil {
			errMsg := "命令执行失败"
			var cmdErr *control.CommandError
			if errors.As(err, &cmdErr) {
				errMsg = cmdErr.Message
			}
			results = append(results, butlerExecuteItemResult{
				ItemID:        act.ItemID,
				CapabilityKey: act.CapabilityKey,
				Status:        "rejected",
				Error:         errMsg,
			})
			continue
		}
		okCount++
		results = append(results, butlerExecuteItemResult{
			ItemID:        act.ItemID,
			CapabilityKey: act.CapabilityKey,
			Status:        "ok",
			Value:         res.Value,
		})
		if snap, exists := devByID[act.ItemID]; exists {
			lastSuccess = policy.SessionContext{
				LastItemID:   snap.ID,
				LastItemName: snap.Name,
				LastRoomName: snap.RoomName,
				LastCapKey:   act.CapabilityKey,
			}
		} else {
			lastSuccess = policy.SessionContext{
				LastItemID: act.ItemID,
				LastCapKey: act.CapabilityKey,
			}
		}
	}

	if lastSuccess.LastItemID != "" {
		s.butlerSessions.updateContext(userID, conversationID, lastSuccess)
	}

	resp := butlerExecuteResponse{Results: results}
	switch {
	case okCount == len(req.Actions):
		resp.Status = "ok"
		resp.Emotion = policy.EmotionShy
		if okCount == 1 {
			resp.Reply = "已执行并核对返回值与设备状态。"
		} else {
			resp.Reply = fmt.Sprintf("已执行并核对全部 %d 条设备指令。", okCount)
		}
	case okCount > 0:
		resp.Status = "partial"
		resp.Emotion = policy.EmotionConfused
		resp.Reply = fmt.Sprintf("共执行 %d 条，其中 %d 条已核对、%d 条失败或结果待核实。", len(req.Actions), okCount, len(req.Actions)-okCount)
	default:
		resp.Status = "rejected"
		resp.Emotion = policy.EmotionDispleased
		if len(results) == 1 && results[0].Error != "" {
			resp.Reply = "未能确认成功：" + results[0].Error
		} else {
			resp.Reply = "未能核实任何指令成功，请核对状态和操作记录。"
		}
	}
	writeJSON(w, http.StatusOK, resp)
}

// ListButlerSuggestions 基于真实成功命令日志挖掘可解释习惯建议（FR-9.3~9.5）。
func (s *Server) ListButlerSuggestions(w http.ResponseWriter, r *http.Request) {
	if s.butler == nil {
		writeJSON(w, http.StatusOK, policy.MineHabits(nil, nil))
		return
	}
	acct, ok := AccountFrom(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, gen.UNAUTHENTICATED, "未登录")
		return
	}
	userID := uuid.UUID(acct.ID)

	var rows []itemstore.ButlerCommandRow
	var err error
	if db, ok := s.butler.(*itemstore.ButlerStore); ok {
		rows, err = db.PersonalCommands(r.Context(), 30, userID)
	} else {
		rows, err = s.butler.ListRecentOkCommands(r.Context(), 30)
	}
	if err != nil {
		s.log.ErrorContext(r.Context(), "读取习惯日志失败", "err", err)
		writeError(w, http.StatusInternalServerError, gen.INTERNAL, "读取操作记录失败")
		return
	}
	dismissed, err := s.butler.ListDismissedSuggestions(r.Context(), userID)
	if err != nil {
		s.log.ErrorContext(r.Context(), "读取已忽略建议失败", "err", err)
		writeError(w, http.StatusInternalServerError, gen.INTERNAL, "读取习惯偏好失败")
		return
	}

	// 建立 itemID -> (capKey -> CapabilitySpec) 的本地映射，供中文能力名与单位展示
	capLookup := make(map[string]map[string]policy.CapabilitySpec)
	if snaps, err := s.buildDeviceSnapshots(r.Context()); err == nil {
		for _, d := range snaps {
			m := make(map[string]policy.CapabilitySpec, len(d.Capabilities))
			for _, c := range d.Capabilities {
				m[c.Key] = c
			}
			capLookup[d.ID] = m
		}
	}

	zone, err := time.LoadLocation(acct.TimeZone)
	if err != nil || acct.TimeZone == "" {
		zone = time.UTC
	}
	inputs := make([]policy.HabitLogInput, 0, len(rows))
	for _, row := range rows {
		itemIDStr := row.ItemID.String()
		capName := row.CapabilityKey
		unit := ""
		if c, ok := capLookup[itemIDStr][row.CapabilityKey]; ok {
			capName = c.Name
			unit = c.Unit
		}
		inputs = append(inputs, policy.HabitLogInput{
			ItemID:        itemIDStr,
			ItemName:      row.ItemName,
			RoomName:      row.RoomName,
			CapabilityKey: row.CapabilityKey,
			CapName:       capName,
			Unit:          unit,
			Target:        row.Target,
			CreatedAt:     row.CreatedAt.In(zone),
		})
	}

	report := policy.MineHabits(inputs, dismissed)
	writeJSON(w, http.StatusOK, report)
}

type butlerDismissRequest struct {
	Key string `json:"key"`
}

// DismissButlerSuggestion 持久化忽略指定习惯建议（路径传 key，匹配 OpenAPI 契约）。
func (s *Server) DismissButlerSuggestion(w http.ResponseWriter, r *http.Request, key string) {
	if unescaped, err := url.PathUnescape(strings.TrimSpace(key)); err == nil {
		key = strings.TrimSpace(unescaped)
	}
	s.dismissButlerSuggestionKey(w, r, key)
}

// DismissButlerSuggestionByBody 持久化忽略指定习惯建议（请求体传 key）。
func (s *Server) DismissButlerSuggestionByBody(w http.ResponseWriter, r *http.Request) {
	var body butlerDismissRequest
	if !decodeJSONBody(w, r, &body) {
		return
	}
	s.dismissButlerSuggestionKey(w, r, strings.TrimSpace(body.Key))
}

func (s *Server) dismissButlerSuggestionKey(w http.ResponseWriter, r *http.Request, key string) {
	if s.butler == nil {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	acct, ok := AccountFrom(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, gen.UNAUTHENTICATED, "未登录")
		return
	}
	userID := uuid.UUID(acct.ID)
	if key == "" || len(key) > 256 {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "建议标识不能为空且长度不超过 256")
		return
	}
	if err := s.butler.DismissSuggestion(r.Context(), userID, key); err != nil {
		s.log.ErrorContext(r.Context(), "记录忽略习惯建议失败", "err", err)
		writeError(w, http.StatusInternalServerError, gen.INTERNAL, "保存偏好失败")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// butlerWhitelistCache 按家庭组隔离缓存当前户型的可控制设备白名单；
// 任何家具/设备、类型模板或房间名发生变更时自动失效并在下次解析时重建。
type butlerWhitelistCache struct {
	mu      sync.RWMutex
	version uint64
	entries map[uuid.UUID][]policy.DeviceSnapshot
}

func newButlerWhitelistCache() *butlerWhitelistCache {
	return &butlerWhitelistCache{
		entries: make(map[uuid.UUID][]policy.DeviceSnapshot),
	}
}

func (s *Server) invalidateButlerWhitelist() {
	if s == nil || s.butlerWhitelist == nil {
		return
	}
	s.butlerWhitelist.mu.Lock()
	s.butlerWhitelist.version++
	s.butlerWhitelist.entries = make(map[uuid.UUID][]policy.DeviceSnapshot)
	s.butlerWhitelist.mu.Unlock()
}

func (s *Server) getButlerWhitelist(ctx context.Context) ([]policy.DeviceSnapshot, error) {
	if s.db() != nil || itemstore.Restricted(ctx) || s.butlerWhitelist == nil {
		return s.buildDeviceSnapshots(ctx)
	}
	hhID := itemstore.HouseholdFrom(ctx)
	s.butlerWhitelist.mu.RLock()
	if cached, ok := s.butlerWhitelist.entries[hhID]; ok {
		out := make([]policy.DeviceSnapshot, len(cached))
		copy(out, cached)
		s.butlerWhitelist.mu.RUnlock()
		return out, nil
	}
	versionBefore := s.butlerWhitelist.version
	s.butlerWhitelist.mu.RUnlock()

	fresh, err := s.buildDeviceSnapshots(ctx)
	if err != nil {
		return nil, err
	}

	s.butlerWhitelist.mu.Lock()
	// 仅在构建期间未发生新的家具/房间变更时写入缓存，避免旧快照覆盖新变更
	if s.butlerWhitelist.version == versionBefore {
		stored := make([]policy.DeviceSnapshot, len(fresh))
		copy(stored, fresh)
		if s.butlerWhitelist.entries == nil {
			s.butlerWhitelist.entries = make(map[uuid.UUID][]policy.DeviceSnapshot)
		}
		s.butlerWhitelist.entries[hhID] = stored
	}
	s.butlerWhitelist.mu.Unlock()
	return fresh, nil
}

func (s *Server) buildDeviceSnapshots(ctx context.Context) ([]policy.DeviceSnapshot, error) {
	kind := "device"
	items, err := s.items.ListItems(ctx, itemstore.ItemFilter{Kind: &kind})
	if err != nil {
		return nil, err
	}
	types, err := s.itemTypes.ListItemTypes(ctx)
	if err != nil {
		return nil, err
	}
	typeMap := make(map[string]ItemType, len(types))
	for _, t := range types {
		typeMap[t.Key] = t
	}
	roomMap := make(map[string]string)
	if s.plan != nil {
		if rooms, err := s.plan.LoadRoomNames(ctx); err == nil {
			for _, rn := range rooms {
				roomMap[rn.Hash] = rn.Name
			}
		}
	}

	out := make([]policy.DeviceSnapshot, 0, len(items))
	for _, it := range items {
		t := typeMap[it.TypeKey]
		caps := make([]policy.CapabilitySpec, 0, len(t.Capabilities))
		for _, c := range t.Capabilities {
			unit := ""
			if c.Unit != nil {
				unit = *c.Unit
			}
			opts := make([]struct {
				Value string
				Label string
			}, 0, len(c.Options))
			for _, o := range c.Options {
				opts = append(opts, struct {
					Value string
					Label string
				}{Value: o.Value, Label: o.Label})
			}
			caps = append(caps, policy.CapabilitySpec{
				Key:      c.Key,
				Name:     c.Name,
				Type:     c.Type,
				Unit:     unit,
				Min:      c.Min,
				Max:      c.Max,
				Step:     c.Step,
				Writable: c.Writable,
				Options:  opts,
			})
		}
		roomHash := ""
		roomName := ""
		if it.RoomHash != nil {
			roomHash = *it.RoomHash
			roomName = roomMap[roomHash]
		}
		out = append(out, policy.DeviceSnapshot{
			ID:           it.ID.String(),
			Name:         it.Name,
			TypeKey:      it.TypeKey,
			TypeName:     t.Name,
			RoomHash:     roomHash,
			RoomName:     roomName,
			Capabilities: caps,
		})
	}
	return out, nil
}
