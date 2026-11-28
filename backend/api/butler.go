package api

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"sync"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/policy"
	itemstore "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

// ButlerStore 是 E4 习惯挖掘与已忽略建议的数据层接缝。
type ButlerStore interface {
	ListRecentOkCommands(ctx context.Context, days int) ([]itemstore.ButlerCommandRow, error)
	ListDismissedSuggestions(ctx context.Context, userID uuid.UUID) (map[string]bool, error)
	DismissSuggestion(ctx context.Context, userID uuid.UUID, key string) error
}

// butlerSessionStore 在内存中按用户保存最近 10 轮指代上下文（FR-9.1 / FR-9.2）。
type butlerSessionStore struct {
	mu       sync.RWMutex
	contexts map[uuid.UUID]policy.SessionContext
	turns    map[uuid.UUID][]string
}

func newButlerSessionStore() *butlerSessionStore {
	return &butlerSessionStore{
		contexts: make(map[uuid.UUID]policy.SessionContext),
		turns:    make(map[uuid.UUID][]string),
	}
}

func (b *butlerSessionStore) get(userID uuid.UUID) policy.SessionContext {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.contexts[userID]
}

func (b *butlerSessionStore) recordTurn(userID uuid.UUID, utterance string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	list := append(b.turns[userID], utterance)
	if len(list) > 10 {
		list = list[len(list)-10:]
	}
	b.turns[userID] = list
}

func (b *butlerSessionStore) updateContext(userID uuid.UUID, ctx policy.SessionContext) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.contexts[userID] = ctx
}

// ProbeButler 非破坏性检测外部 LLM（DeepSeek / OpenAI 兼容）连通性。
func (s *Server) ProbeButler(w http.ResponseWriter, r *http.Request) {
	if s.llm == nil {
		writeJSON(w, http.StatusOK, policy.ProbeResult{
			OK:         false,
			Configured: false,
			Model:      "deepseek-chat",
			Detail:     "未启用外部 LLM 客户端，当前自动使用本地关键词降级解析器",
		})
		return
	}
	res := s.llm.Probe(r.Context())
	writeJSON(w, http.StatusOK, res)
}

type butlerParseRequest struct {
	Utterance     string `json:"utterance"`
	ForceFallback bool   `json:"forceFallback,omitempty"`
	ClarifyItemID string `json:"clarifyItemId,omitempty"`
}

// ParseButler 解析单句自然语言并完成本地白名单校验、指代消解、歧义反问与高危判定。
// 遵循 SRS §4.5–4.6：外发给 LLM 的仅限单句 utterance 文本，户型与设备列表只留在本机。
func (s *Server) ParseButler(w http.ResponseWriter, r *http.Request) {
	var req butlerParseRequest
	if !decodeJSONBody(w, r, &req) {
		return
	}
	utterance := strings.TrimSpace(req.Utterance)
	if utterance == "" {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "请输入自然语言指令")
		return
	}
	if len([]rune(utterance)) > 200 {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "单句指令不能超过 200 个字符")
		return
	}

	acct, ok := AccountFrom(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, gen.UNAUTHENTICATED, "未登录")
		return
	}
	userID := uuid.UUID(acct.ID)
	s.butlerSessions.recordTurn(userID, utterance)

	devices, err := s.buildDeviceSnapshots(r.Context())
	if err != nil {
		s.log.ErrorContext(r.Context(), "构建管家设备快照失败", "err", err)
		writeError(w, http.StatusInternalServerError, gen.INTERNAL, "读取本地设备列表失败")
		return
	}

	var parsed policy.ParsedIntent
	source := "keyword-fallback"
	parsedOK := false

	if !req.ForceFallback && s.llm != nil && s.llm.Configured() {
		if p, err := s.llm.ParseUtterance(r.Context(), utterance); err == nil {
			parsed = p
			source = "deepseek"
			parsedOK = true
		} else {
			s.log.InfoContext(r.Context(), "外部 LLM 解析失败，已自动降级至本地关键词解析", "err", err)
		}
	}

	if !parsedOK {
		if p, ok := policy.KeywordParse(utterance); ok {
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
				"把卧室窗帘拉上",
			},
		})
		return
	}

	// 若用户从歧义候选列表点选了明确设备，缩小本地匹配集到该单台设备
	targetDevices := devices
	if cid := strings.TrimSpace(req.ClarifyItemID); cid != "" {
		filtered := make([]policy.DeviceSnapshot, 0, 1)
		for _, d := range devices {
			if d.ID == cid {
				filtered = append(filtered, d)
				parsed.Room = d.RoomName
				parsed.Device = d.Name
				break
			}
		}
		if len(filtered) > 0 {
			targetDevices = filtered
		}
	}

	userCtx := s.butlerSessions.get(userID)
	resolution := policy.ResolveIntent(parsed, source, targetDevices, userCtx)
	writeJSON(w, http.StatusOK, resolution)
}

type butlerExecuteAction struct {
	ItemID        string `json:"itemId"`
	CapabilityKey string `json:"capabilityKey"`
	Value         any    `json:"value"`
}

type butlerExecuteRequest struct {
	Actions           []butlerExecuteAction `json:"actions"`
	ConfirmedHighRisk bool                  `json:"confirmedHighRisk,omitempty"`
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
	if len(req.Actions) == 0 {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "待执行指令列表不能为空")
		return
	}
	if len(req.Actions) >= 3 && !req.ConfirmedHighRisk {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "批量影响 3 台及以上设备属于高危操作，请完成二次确认后再执行")
		return
	}

	acct, ok := AccountFrom(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, gen.UNAUTHENTICATED, "未登录")
		return
	}
	userID := uuid.UUID(acct.ID)

	// 预先读取设备名称与房间名，用于执行成功后更新指代上下文
	devByID := make(map[string]policy.DeviceSnapshot)
	if snaps, err := s.buildDeviceSnapshots(r.Context()); err == nil {
		for _, d := range snaps {
			devByID[d.ID] = d
		}
	}

	results := make([]butlerExecuteItemResult, 0, len(req.Actions))
	okCount := 0
	var lastSuccess policy.SessionContext

	for _, act := range req.Actions {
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
		res, err := s.commands.Handle(r.Context(), control.Command{
			RequestID:     uuid.New(),
			ItemID:        itemUUID,
			CapabilityKey: act.CapabilityKey,
			Value:         act.Value,
			CreatedBy:     userID,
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
		s.butlerSessions.updateContext(userID, lastSuccess)
	}

	resp := butlerExecuteResponse{Results: results}
	switch {
	case okCount == len(req.Actions):
		resp.Status = "ok"
		resp.Emotion = policy.EmotionShy
		if okCount == 1 {
			resp.Reply = "已完成执行，状态已同步到户型画布。"
		} else {
			resp.Reply = fmt.Sprintf("已成功执行全部 %d 条设备指令。", okCount)
		}
	case okCount > 0:
		resp.Status = "partial"
		resp.Emotion = policy.EmotionConfused
		resp.Reply = fmt.Sprintf("共执行 %d 条，其中 %d 条成功、%d 条被拒绝。", len(req.Actions), okCount, len(req.Actions)-okCount)
	default:
		resp.Status = "rejected"
		resp.Emotion = policy.EmotionDispleased
		resp.Reply = "本次指令未通过控制层校验，已全部拦截。"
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

	rows, err := s.butler.ListRecentOkCommands(r.Context(), 30)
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
			CreatedAt:     row.CreatedAt,
		})
	}

	report := policy.MineHabits(inputs, dismissed)
	writeJSON(w, http.StatusOK, report)
}

type butlerDismissRequest struct {
	Key string `json:"key"`
}

// DismissButlerSuggestion 持久化忽略指定习惯建议，后续不再推送（FR-9.5）。
func (s *Server) DismissButlerSuggestion(w http.ResponseWriter, r *http.Request) {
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

	key := strings.TrimSpace(chi.URLParam(r, "key"))
	if key != "" {
		if unescaped, err := url.PathUnescape(key); err == nil {
			key = strings.TrimSpace(unescaped)
		}
	}
	if key == "" {
		var body butlerDismissRequest
		if !decodeJSONBody(w, r, &body) {
			return
		}
		key = strings.TrimSpace(body.Key)
	}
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
