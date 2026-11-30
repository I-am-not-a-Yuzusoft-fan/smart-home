package control

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/policy"
	itemstore "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
	storegen "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store/gen"
)

var (
	ErrItemNotFound = errors.New("物品不存在")
	ErrTypeNotFound = errors.New("类型不存在")
)

type Command struct {
	RequestID     uuid.UUID
	ItemID        uuid.UUID
	CapabilityKey string
	Value         any
	Source        string // 默认 "manual"；策略/场景自动下发传 "automation"
	CreatedBy     uuid.UUID
}

type CommandResult struct {
	RequestID uuid.UUID
	Status    string
	Value     any
}

type CommandHandler interface {
	Handle(ctx context.Context, command Command) (CommandResult, error)
	ListLogs(ctx context.Context, limit int32) ([]storegen.ListCommandLogsRow, error)
	ListStates(ctx context.Context, itemID uuid.UUID) ([]storegen.CapabilityState, error)
	ListHistory(ctx context.Context, itemID uuid.UUID, capabilityKey *string, limit int32) ([]storegen.StateHistory, error)
}

type Handler struct {
	pool        *pgxpool.Pool
	adapter     device.Adapter
	timeout     time.Duration
	broadcaster Broadcaster
	yields      *YieldStore
}

type Broadcaster interface {
	Broadcast(StateMessage)
}

type StateMessage struct {
	ItemID        uuid.UUID
	CapabilityKey string
	Value         any
	Source        string
	UpdatedAt     time.Time
}

func NewCommandHandler(pool *pgxpool.Pool, adapter device.Adapter, timeout time.Duration) *Handler {
	return &Handler{pool: pool, adapter: adapter, timeout: timeout, yields: NewYieldStore()}
}

func (h *Handler) SetBroadcaster(broadcaster Broadcaster) {
	h.broadcaster = broadcaster
}

func (h *Handler) Yields() *YieldStore {
	return h.yields
}

func (h *Handler) SetYields(store *YieldStore) {
	if store != nil {
		h.yields = store
	}
}

func (h *Handler) ListLogs(ctx context.Context, limit int32) ([]storegen.ListCommandLogsRow, error) {
	return storegen.New(h.pool).ListCommandLogs(ctx, limit)
}

func (h *Handler) ListStates(ctx context.Context, itemID uuid.UUID) ([]storegen.CapabilityState, error) {
	return storegen.New(h.pool).ListStatesByItem(ctx, pgUUID(itemID))
}

func (h *Handler) ListAllStates(ctx context.Context) ([]storegen.CapabilityState, error) {
	return storegen.New(h.pool).ListAllStates(ctx)
}

func (h *Handler) ListHistory(ctx context.Context, itemID uuid.UUID, capabilityKey *string, limit int32) ([]storegen.StateHistory, error) {
	return h.ListHistoryRange(ctx, itemID, capabilityKey, nil, nil, limit)
}

// SimulatorConfig 是控制层对外暴露的模拟器运行配置视图（隔离设备层与接口层）。
type SimulatorConfig struct {
	DelayMs     int
	FailureRate float64
}

func (h *Handler) GetSimulatorConfig() SimulatorConfig {
	// 不按具体模拟器类型断言：复合 Adapter 通过可选能力把同一个模拟器透出来。
	sim, ok := device.AsTunableSimulator(h.adapter)
	if !ok {
		return SimulatorConfig{}
	}
	c := sim.Config()
	return SimulatorConfig{DelayMs: c.DelayMs, FailureRate: c.FailureRate}
}

func (h *Handler) UpdateSimulatorConfig(delayMs int, failureRate float64) (SimulatorConfig, bool) {
	sim, ok := device.AsTunableSimulator(h.adapter)
	if !ok {
		return SimulatorConfig{}, false
	}
	c := sim.UpdateConfig(time.Duration(delayMs)*time.Millisecond, failureRate)
	return SimulatorConfig{DelayMs: c.DelayMs, FailureRate: c.FailureRate}, true
}

func (h *Handler) ListHistoryRange(
	ctx context.Context,
	itemID uuid.UUID,
	capabilityKey *string,
	from, to *time.Time,
	limit int32,
) ([]storegen.StateHistory, error) {
	return itemstore.ListStateHistoryRange(ctx, h.pool, itemID, capabilityKey, from, to, limit)
}

// CleanupRetention 按 NFR-16 清理超过 30 天的 state_history 与超过 90 天的 command_log。
func (h *Handler) CleanupRetention(ctx context.Context) (int64, int64, error) {
	return itemstore.CleanupRetention(ctx, h.pool)
}

func (h *Handler) Handle(ctx context.Context, command Command) (CommandResult, error) {
	q := storegen.New(h.pool)
	requestID := pgUUID(command.RequestID)
	if existing, err := q.GetCommandByRequestID(ctx, requestID); err == nil {
		if existing.Status == "ok" {
			var value any
			_ = json.Unmarshal(existing.Target, &value)
			return CommandResult{RequestID: command.RequestID, Status: "ok", Value: value}, nil
		}
		return CommandResult{}, &CommandError{Code: replayErrorCode(existing), Message: text(existing.Error)}
	}

	item, err := q.GetItem(ctx, pgUUID(command.ItemID))
	if errors.Is(err, pgx.ErrNoRows) {
		return CommandResult{}, &CommandError{Code: "NOT_FOUND", Message: "物品不存在"}
	}
	if err != nil {
		return CommandResult{}, err
	}
	typ, err := q.GetItemType(ctx, item.TypeKey)
	if errors.Is(err, pgx.ErrNoRows) {
		return CommandResult{}, &CommandError{Code: "NOT_FOUND", Message: "类型不存在"}
	}
	if err != nil {
		return CommandResult{}, err
	}
	if typ.Kind != "device" {
		return CommandResult{}, &CommandError{Code: "VALIDATION_FAILED", Message: "家具没有设备能力"}
	}

	var capabilities []struct {
		Key     string   `json:"key"`
		Type    string   `json:"type"`
		Min     *float64 `json:"min"`
		Max     *float64 `json:"max"`
		Step    *float64 `json:"step"`
		Options []struct {
			Value string `json:"value"`
		} `json:"options"`
		Writable bool `json:"writable"`
	}
	if err := json.Unmarshal(typ.Capabilities, &capabilities); err != nil {
		return CommandResult{}, err
	}
	var capability *struct {
		Key     string   `json:"key"`
		Type    string   `json:"type"`
		Min     *float64 `json:"min"`
		Max     *float64 `json:"max"`
		Step    *float64 `json:"step"`
		Options []struct {
			Value string `json:"value"`
		} `json:"options"`
		Writable bool `json:"writable"`
	}
	for i := range capabilities {
		if capabilities[i].Key == command.CapabilityKey {
			capability = &capabilities[i]
			break
		}
	}
	if capability == nil {
		return CommandResult{}, &CommandError{Code: "VALIDATION_FAILED", Message: "该物品没有能力项 " + command.CapabilityKey}
	}
	if !capability.Writable {
		return CommandResult{}, &CommandError{Code: "VALIDATION_FAILED", Message: "能力项 " + command.CapabilityKey + " 不可写"}
	}
	source := command.Source
	if source == "" {
		source = "manual"
	}

	if msg, code, ok := validateValue(command.Value, capability); !ok {
		target, _ := json.Marshal(command.Value)
		tx, err := h.pool.Begin(ctx)
		if err != nil {
			return CommandResult{}, err
		}
		defer func() { _ = tx.Rollback(ctx) }()
		txq := q.WithTx(tx)
		now := time.Now()
		if _, err := txq.InsertCommand(ctx, storegen.InsertCommandParams{
			RequestID:     pgUUID(command.RequestID),
			ItemID:        pgUUID(command.ItemID),
			CapabilityKey: pgText(command.CapabilityKey),
			Target:        target,
			Status:        "rejected",
			Source:        source,
			CreatedBy:     pgUUID(command.CreatedBy),
		}); err != nil {
			return CommandResult{}, err
		}
		if err := txq.CompleteCommand(ctx, storegen.CompleteCommandParams{
			RequestID:   pgUUID(command.RequestID),
			Status:      "rejected",
			Error:       pgText(msg),
			ErrorCode:   pgText(code),
			CompletedAt: pgTime(now),
			DurationMs:  pgInt32(0),
		}); err != nil {
			return CommandResult{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return CommandResult{}, err
		}
		return CommandResult{}, &CommandError{Code: code, Message: msg}
	}

	// FR-5.9 手动接管让位：
	// - 手动命令：先记录 (itemId, capabilityKey) 的手动时刻与本房间环境基线，再下发；
	// - 自动策略命令：检查是否仍在 30 分钟让位窗口内且未触发环境突变解除，受抑则拒绝并留痕。
	if h.yields != nil {
		now := h.yields.Now()
		if source == "manual" {
			baseline, hasBaseline := readRoomEnvReadings(ctx, h.pool, item.RoomHash, false)
			h.yields.RecordManual(command.ItemID, command.CapabilityKey, baseline, hasBaseline, now)
		} else if source == "automation" {
			if entry, exists := h.yields.Get(command.ItemID, command.CapabilityKey); exists {
				current, _ := readRoomEnvReadings(ctx, h.pool, item.RoomHash, false)
				dec := policy.EvaluateYield(policy.YieldInput{
					ManualAt:    entry.ManualAt,
					Now:         now,
					HasBaseline: entry.HasBaseline,
					Baseline:    entry.Baseline,
					Current:     current,
				})
				if dec.Suppressed {
					target, _ := json.Marshal(command.Value)
					tx, err := h.pool.Begin(ctx)
					if err != nil {
						return CommandResult{}, err
					}
					defer func() { _ = tx.Rollback(ctx) }()
					txq := q.WithTx(tx)
					if _, err := txq.InsertCommand(ctx, storegen.InsertCommandParams{
						RequestID:     requestID,
						ItemID:        pgUUID(command.ItemID),
						CapabilityKey: pgText(command.CapabilityKey),
						Target:        target,
						Status:        "rejected",
						Source:        source,
						CreatedBy:     pgUUID(command.CreatedBy),
					}); err != nil {
						return CommandResult{}, err
					}
					if err := txq.CompleteCommand(ctx, storegen.CompleteCommandParams{
						RequestID:   requestID,
						Status:      "rejected",
						Error:       pgText(dec.Reason),
						ErrorCode:   pgText("CONFLICT"),
						CompletedAt: pgTime(now),
						DurationMs:  pgInt32(0),
					}); err != nil {
						return CommandResult{}, err
					}
					if err := tx.Commit(ctx); err != nil {
						return CommandResult{}, err
					}
					return CommandResult{}, &CommandError{Code: "CONFLICT", Message: dec.Reason}
				}
				// 窗口过期或环境突变超阈值：立即清除让位标记并继续下发。
				h.yields.Clear(command.ItemID, command.CapabilityKey)
			}
		}
	}

	target, _ := json.Marshal(command.Value)
	tx, err := h.pool.Begin(ctx)
	if err != nil {
		return CommandResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	txq := q.WithTx(tx)
	startedAt := time.Now()
	if _, err := txq.InsertCommand(ctx, storegen.InsertCommandParams{
		RequestID:     requestID,
		ItemID:        pgUUID(command.ItemID),
		CapabilityKey: pgText(command.CapabilityKey),
		Target:        target,
		Status:        "failed",
		Source:        source,
		CreatedBy:     pgUUID(command.CreatedBy),
	}); err != nil {
		return CommandResult{}, err
	}

	execCtx, cancel := context.WithTimeout(ctx, h.timeout)
	defer cancel()
	value, dispatchErr := h.adapter.Dispatch(execCtx, device.Command{
		RequestID: command.RequestID, ItemID: command.ItemID,
		CapabilityKey: command.CapabilityKey, Value: command.Value, Source: source,
		Driver: typ.Driver.String, Binding: bindingOf(item.Attrs),
	})
	if dispatchErr != nil {
		status := "failed"
		code := "DEVICE_UNAVAILABLE"
		message := "设备不可用"
		if errors.Is(dispatchErr, device.ErrTimeout) {
			status = "timeout"
			code = "DEVICE_TIMEOUT"
			message = "设备没有响应，请稍后重试"
		}
		completedAt := time.Now()
		if err := txq.CompleteCommand(ctx, storegen.CompleteCommandParams{
			RequestID: requestID, Status: status, Error: pgText(message), ErrorCode: pgText(code),
			CompletedAt: pgTime(completedAt), DurationMs: pgInt32(int32(completedAt.Sub(startedAt).Milliseconds())),
		}); err != nil {
			return CommandResult{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return CommandResult{}, err
		}
		return CommandResult{}, &CommandError{Code: code, Message: message}
	}

	valueJSON, _ := json.Marshal(value)
	completedAt := time.Now()
	if err := txq.UpsertState(ctx, storegen.UpsertStateParams{
		ItemID: pgUUID(command.ItemID), CapabilityKey: command.CapabilityKey,
		Value: valueJSON, Source: source, UpdatedAt: pgTime(completedAt),
	}); err != nil {
		return CommandResult{}, err
	}
	if err := txq.InsertHistory(ctx, storegen.InsertHistoryParams{
		ItemID: pgUUID(command.ItemID), CapabilityKey: command.CapabilityKey,
		Value: valueJSON, Source: source, RecordedAt: pgTime(completedAt),
	}); err != nil {
		return CommandResult{}, err
	}
	if err := txq.CompleteCommand(ctx, storegen.CompleteCommandParams{
		RequestID: requestID, Status: "ok", Error: pgtype.Text{}, ErrorCode: pgtype.Text{},
		CompletedAt: pgTime(completedAt), DurationMs: pgInt32(int32(completedAt.Sub(startedAt).Milliseconds())),
	}); err != nil {
		return CommandResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return CommandResult{}, err
	}
	if h.broadcaster != nil {
		h.broadcaster.Broadcast(StateMessage{
			ItemID: command.ItemID, CapabilityKey: command.CapabilityKey,
			Value: value, Source: source, UpdatedAt: completedAt,
		})
	}
	return CommandResult{RequestID: command.RequestID, Status: "ok", Value: value}, nil
}

type CommandError struct {
	Code    string
	Message string
}

func (e *CommandError) Error() string { return e.Message }

// replayErrorCode 返回首次执行时的错误码。
// 老数据没有 error_code 列，退回按 status 推一个最接近的码。
func replayErrorCode(existing storegen.GetCommandByRequestIDRow) string {
	if existing.ErrorCode.Valid && existing.ErrorCode.String != "" {
		return existing.ErrorCode.String
	}
	return statusErrorCode(existing.Status)
}

func statusErrorCode(status string) string {
	if status == "rejected" {
		return "RANGE_OUT_OF_BOUNDS"
	}
	if status == "timeout" {
		return "DEVICE_TIMEOUT"
	}
	return "DEVICE_UNAVAILABLE"
}
func text(v pgtype.Text) string {
	if v.Valid {
		return v.String
	}
	return ""
}

// BindingAttrsKey 是 item.attrs 里存放设备连接绑定的键。
//
// attrs 是通用 JSONB（未来还可能放材质、模型等展示字段），不能让改一个外观
// 属性就触发驱动重连；绑定只认这个子对象，且只放非敏感信息。
const BindingAttrsKey = "binding"

// bindingOf 把物品 attrs 里的 binding 子对象投影成驱动需要的绑定信息。
// 形状不对时按空绑定处理，由驱动在 Open/Probe 时给出可识别错误。
func bindingOf(raw json.RawMessage) device.Binding {
	if len(raw) == 0 {
		return nil
	}
	var attrs map[string]json.RawMessage
	if err := json.Unmarshal(raw, &attrs); err != nil {
		return nil
	}
	rawBinding, ok := attrs[BindingAttrsKey]
	if !ok {
		return nil
	}
	var binding device.Binding
	if err := json.Unmarshal(rawBinding, &binding); err != nil {
		return nil
	}
	return binding
}

func pgUUID(id uuid.UUID) pgtype.UUID { return pgtype.UUID{Bytes: id, Valid: true} }
func pgText(v string) pgtype.Text     { return pgtype.Text{String: v, Valid: v != ""} }
func pgTextPtr(v *string) pgtype.Text {
	if v == nil {
		return pgtype.Text{}
	}
	return pgtype.Text{String: *v, Valid: true}
}
func pgTime(v time.Time) pgtype.Timestamptz { return pgtype.Timestamptz{Time: v, Valid: true} }
func pgInt32(v int32) pgtype.Int4           { return pgtype.Int4{Int32: v, Valid: true} }

func validateValue(value any, capability *struct {
	Key     string   `json:"key"`
	Type    string   `json:"type"`
	Min     *float64 `json:"min"`
	Max     *float64 `json:"max"`
	Step    *float64 `json:"step"`
	Options []struct {
		Value string `json:"value"`
	} `json:"options"`
	Writable bool `json:"writable"`
}) (string, string, bool) {
	switch capability.Type {
	case "bool":
		_, ok := value.(bool)
		if !ok {
			return fmt.Sprintf("「%s」必须是布尔值", capability.Key), "VALIDATION_FAILED", false
		}
	case "number":
		n, ok := value.(float64)
		if !ok {
			return fmt.Sprintf("「%s」必须是数字", capability.Key), "VALIDATION_FAILED", false
		}
		if capability.Min != nil && n < *capability.Min {
			return fmt.Sprintf("「%s」不能小于 %v", capability.Key, *capability.Min), "RANGE_OUT_OF_BOUNDS", false
		}
		if capability.Max != nil && n > *capability.Max {
			return fmt.Sprintf("「%s」不能大于 %v", capability.Key, *capability.Max), "RANGE_OUT_OF_BOUNDS", false
		}
	case "enum":
		s, ok := value.(string)
		if !ok {
			return fmt.Sprintf("「%s」必须是字符串枚举值", capability.Key), "VALIDATION_FAILED", false
		}
		for _, option := range capability.Options {
			if option.Value == s {
				return "", "", true
			}
		}
		return fmt.Sprintf("「%s」的值不在允许选项中", capability.Key), "VALIDATION_FAILED", false
	case "string":
		_, ok := value.(string)
		if !ok {
			return fmt.Sprintf("「%s」必须是字符串", capability.Key), "VALIDATION_FAILED", false
		}
	default:
		return "能力类型不受支持", "VALIDATION_FAILED", false
	}
	return "", "", true
}
