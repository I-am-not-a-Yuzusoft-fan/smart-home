package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	openapi_types "github.com/oapi-codegen/runtime/types"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	itemstore "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
	storegen "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store/gen"
)

type CommandHandler interface {
	Handle(context.Context, control.Command) (control.CommandResult, error)
	ListLogs(context.Context, int32) ([]storegen.ListCommandLogsRow, error)
	ListStates(context.Context, uuid.UUID) ([]storegen.CapabilityState, error)
	ListAllStates(context.Context) ([]storegen.CapabilityState, error)
	ListHistory(context.Context, uuid.UUID, *string, int32) ([]storegen.StateHistory, error)
	ListHistoryRange(context.Context, uuid.UUID, *string, *time.Time, *time.Time, int32) ([]storegen.StateHistory, error)
}

func (s *Server) SendItemCommand(w http.ResponseWriter, r *http.Request, id openapi_types.UUID) {
	var body struct {
		gen.CommandInput
		ExpectedUpdatedAt *time.Time      `json:"expectedUpdatedAt"`
		DepartureRoom     json.RawMessage `json:"departureRoomHash"`
	}
	if !decodeJSONBody(w, r, &body) {
		return
	}
	account, ok := AccountFrom(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, gen.UNAUTHENTICATED, "未登录")
		return
	}
	accountID, err := uuid.Parse(account.ID.String())
	if err != nil {
		writeError(w, http.StatusInternalServerError, gen.INTERNAL, "会话用户数据无效")
		return
	}
	cmd := control.Command{
		ExpectedUpdatedAt: body.ExpectedUpdatedAt,
		RequestID:         uuid.UUID(body.RequestId),
		ItemID:            uuid.UUID(id),
		CapabilityKey:     body.CapabilityKey,
		Value:             body.Value,
		CreatedBy:         accountID,
	}
	if body.DepartureRoom != nil {
		var room string
		if json.Unmarshal(body.DepartureRoom, &room) != nil || strings.TrimSpace(room) == "" || len(room) > 128 || body.ExpectedUpdatedAt == nil {
			writeError(w, 409, gen.CONFLICT, "请刷新后重新核对离家灯光和房间")
			return
		}
		if body.Value != false || body.CapabilityKey != "on" {
			writeError(w, 403, gen.FORBIDDEN, "此操作只可关闭选定的仿真灯")
			return
		}
		// A departure selection may not take over even the same user's manual hold.
		cmd.Source = "automation"
		cmd.SimulatorOnly = true
		cmd.DepartureRoom = room
	}
	var result control.CommandResult
	var verified *string
	var observation *gen.CapabilityState
	if r.Header.Get("X-Agent-Editor") == "1" {
		// A confirmed command from the editor still goes through the normal
		// access, manual hold, device and lease checks. Never trust a tab that
		// has changed owner or a stale first reading.
		if !agentEnabled() || account.Role != "admin" || account.Panel || account.Policy.Restricted || account.HouseholdID == nil ||
			r.Header.Get("X-Agent-User") != accountID.String() || r.Header.Get("X-Agent-Home") != account.HouseholdID.String() ||
			account.AccessRevision == "" || r.Header.Get("X-Agent-Access") != account.AccessRevision ||
			r.Header.Get("X-Confirm-Device") != id.String() || body.DepartureRoom != nil {
			writeError(w, 403, gen.FORBIDDEN, "请重新登录并核对画布和设备授权。")
			return
		}
		if cmd.ExpectedUpdatedAt == nil {
			cmd.ExpectUnreported = true
			cmd.SimulatorOnly = true
		}
		var receipt assistantReceipt
		receipt, err = s.dispatchChecked(r.Context(), cmd)
		result, verified, observation = receipt.CommandResult, &receipt.Verified, receipt.Observation
	} else {
		result, err = s.commands.Handle(r.Context(), cmd)
	}
	if err != nil {
		var commandErr *control.CommandError
		if errors.As(err, &commandErr) {
			s.log.InfoContext(r.Context(), "命令校验错误", "code", commandErr.Code, "message", commandErr.Message)
			status := http.StatusBadRequest
			code := gen.VALIDATIONFAILED
			switch commandErr.Code {
			case "FORBIDDEN":
				status, code = http.StatusForbidden, gen.FORBIDDEN
			case "NOT_FOUND":
				status, code = http.StatusNotFound, gen.NOTFOUND
			case "RANGE_OUT_OF_BOUNDS":
				status, code = http.StatusBadRequest, gen.RANGEOUTOFBOUNDS
			case "VALIDATION_FAILED":
				status, code = http.StatusBadRequest, gen.VALIDATIONFAILED
			case "DEVICE_UNAVAILABLE":
				status, code = http.StatusServiceUnavailable, gen.DEVICEUNAVAILABLE
			case "DEVICE_TIMEOUT":
				status, code = http.StatusServiceUnavailable, gen.DEVICETIMEOUT
			case "CONFLICT":
				status, code = http.StatusConflict, gen.CONFLICT
			}
			writeError(w, status, code, commandErr.Message)
			return
		}
		s.log.ErrorContext(r.Context(), "下发设备命令失败", "err", err)
		writeError(w, http.StatusInternalServerError, gen.INTERNAL, "命令执行失败")
		return
	}
	writeJSON(w, http.StatusAccepted, gen.CommandResult{
		RequestId:   openapi_types.UUID(result.RequestID),
		Status:      gen.CommandResultStatusOk,
		Value:       result.Value,
		Verified:    verified,
		Observation: observation,
	})
}

func (s *Server) ListCommandLogs(w http.ResponseWriter, r *http.Request, params gen.ListCommandLogsParams) {
	if itemstore.Restricted(r.Context()) {
		writeError(w, http.StatusForbidden, gen.FORBIDDEN, "当前授权不允许查看家庭日志")
		return
	}
	limit := int32(50)
	if params.Limit != nil {
		if *params.Limit < 1 || *params.Limit > 200 {
			writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "limit 必须在 1–200")
			return
		}
		limit = int32(*params.Limit)
	}
	logs, err := s.commands.ListLogs(r.Context(), limit)
	if err != nil {
		s.log.ErrorContext(r.Context(), "读取操作记录失败", "err", err)
		writeError(w, http.StatusInternalServerError, gen.INTERNAL, "读取操作记录失败")
		return
	}
	out := make([]gen.CommandLog, 0, len(logs))
	for _, log := range logs {
		row := gen.CommandLog{
			Id:        log.ID,
			RequestId: openapi_types.UUID(log.RequestID.Bytes),
			CreatedAt: log.CreatedAt.Time,
			Status:    gen.CommandLogStatus(log.Status),
			Source:    gen.CommandLogSource(log.Source),
		}
		if log.ItemID.Valid {
			id := openapi_types.UUID(log.ItemID.Bytes)
			row.ItemId = &id
		}
		if log.CapabilityKey.Valid {
			row.CapabilityKey = &log.CapabilityKey.String
		}
		if len(log.Target) > 0 {
			row.Target = log.Target
		}
		if log.ErrorCode.Valid {
			code := log.ErrorCode.String
			row.ErrorCode = &code
		}
		if log.Error.Valid {
			row.Error = &log.Error.String
		}
		if log.CompletedAt.Valid {
			row.CompletedAt = &log.CompletedAt.Time
		}
		if log.DurationMs.Valid {
			durationMs := int(log.DurationMs.Int32)
			row.DurationMs = &durationMs
		}
		out = append(out, row)
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) ListItemHistory(w http.ResponseWriter, r *http.Request, id openapi_types.UUID, params gen.ListItemHistoryParams) {
	if !itemstore.CanViewItem(r.Context(), id) {
		writeError(w, http.StatusForbidden, gen.FORBIDDEN, "当前授权不允许查看设备")
		return
	}
	if _, err := s.items.GetItem(r.Context(), uuid.UUID(id)); err != nil {
		if errors.Is(err, itemstore.ErrItemNotFound) {
			writeError(w, http.StatusNotFound, gen.NOTFOUND, "物品不存在")
			return
		}
		s.log.ErrorContext(r.Context(), "读取物品失败", "err", err)
		writeError(w, http.StatusInternalServerError, gen.INTERNAL, "读取物品失败")
		return
	}
	limit := int32(100)
	if params.Limit != nil {
		if *params.Limit < 1 || *params.Limit > 500 {
			writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "limit 必须在 1–500")
			return
		}
		limit = int32(*params.Limit)
	}
	var fromTime, toTime *time.Time
	if rawFrom := strings.TrimSpace(r.URL.Query().Get("from")); rawFrom != "" {
		t, err := time.Parse(time.RFC3339, rawFrom)
		if err != nil {
			writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "from 必须是合法的 RFC3339 时间戳")
			return
		}
		fromTime = &t
	}
	if rawTo := strings.TrimSpace(r.URL.Query().Get("to")); rawTo != "" {
		t, err := time.Parse(time.RFC3339, rawTo)
		if err != nil {
			writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "to 必须是合法的 RFC3339 时间戳")
			return
		}
		toTime = &t
	}
	history, err := s.commands.ListHistoryRange(r.Context(), uuid.UUID(id), params.Key, fromTime, toTime, limit)
	if err != nil {
		s.log.ErrorContext(r.Context(), "读取状态历史失败", "err", err)
		writeError(w, http.StatusInternalServerError, gen.INTERNAL, "读取状态历史失败")
		return
	}
	out := make([]gen.StateHistory, 0, len(history))
	for _, row := range history {
		var value any
		if err := json.Unmarshal(row.Value, &value); err != nil {
			writeError(w, http.StatusInternalServerError, gen.INTERNAL, "读取状态历史失败")
			return
		}
		out = append(out, gen.StateHistory{
			Id:            int64(row.ID),
			ItemId:        openapi_types.UUID(row.ItemID.Bytes),
			CapabilityKey: row.CapabilityKey,
			Value:         value,
			Source:        gen.StateHistorySource(row.Source),
			RecordedAt:    row.RecordedAt.Time,
		})
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) ListItemStates(w http.ResponseWriter, r *http.Request, id openapi_types.UUID) {
	if !itemstore.CanViewItem(r.Context(), id) {
		writeError(w, http.StatusForbidden, gen.FORBIDDEN, "当前授权不允许查看设备")
		return
	}
	if _, err := s.items.GetItem(r.Context(), uuid.UUID(id)); err != nil {
		if errors.Is(err, itemstore.ErrItemNotFound) {
			writeError(w, http.StatusNotFound, gen.NOTFOUND, "物品不存在")
			return
		}
		s.log.ErrorContext(r.Context(), "读取物品失败", "err", err)
		writeError(w, http.StatusInternalServerError, gen.INTERNAL, "读取物品失败")
		return
	}
	states, err := s.commands.ListStates(r.Context(), uuid.UUID(id))
	if err != nil {
		s.log.ErrorContext(r.Context(), "读取设备状态失败", "err", err)
		writeError(w, http.StatusInternalServerError, gen.INTERNAL, "读取设备状态失败")
		return
	}
	out := make([]gen.CapabilityState, 0, len(states))
	for _, state := range states {
		var value any
		if err := json.Unmarshal(state.Value, &value); err != nil {
			s.log.ErrorContext(r.Context(), "设备状态值不是合法 JSON", "err", err)
			writeError(w, http.StatusInternalServerError, gen.INTERNAL, "读取设备状态失败")
			return
		}
		out = append(out, gen.CapabilityState{
			ItemId:        openapi_types.UUID(state.ItemID.Bytes),
			CapabilityKey: state.CapabilityKey,
			Value:         value,
			Source:        gen.CapabilityStateSource(state.Source),
			UpdatedAt:     state.UpdatedAt.Time,
		})
	}
	writeJSON(w, http.StatusOK, out)
}
