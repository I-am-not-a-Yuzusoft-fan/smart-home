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
	HouseholdID   uuid.UUID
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
	hh := pgUUID(itemstore.HouseholdFrom(ctx))
	rows, err := h.pool.Query(ctx, `
		SELECT id, request_id, item_id, capability_key, target, status, error, error_code,
		       source, created_by, created_at, completed_at, duration_ms
		FROM command_log
		WHERE household_id = $1
		ORDER BY created_at DESC, id DESC
		LIMIT $2
	`, hh, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]storegen.ListCommandLogsRow, 0)
	for rows.Next() {
		var r storegen.ListCommandLogsRow
		if err := rows.Scan(
			&r.ID, &r.RequestID, &r.ItemID, &r.CapabilityKey, &r.Target, &r.Status,
			&r.Error, &r.ErrorCode, &r.Source, &r.CreatedBy,
			&r.CreatedAt, &r.CompletedAt, &r.DurationMs,
		); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (h *Handler) ListStates(ctx context.Context, itemID uuid.UUID) ([]storegen.CapabilityState, error) {
	hh := pgUUID(itemstore.HouseholdFrom(ctx))
	rows, err := h.pool.Query(ctx, `
		SELECT cs.item_id, cs.capability_key, cs.value, cs.source, cs.updated_at
		FROM capability_state cs
		JOIN item i ON i.id = cs.item_id
		WHERE cs.item_id = $1 AND i.household_id = $2
		ORDER BY cs.capability_key
	`, pgUUID(itemID), hh)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]storegen.CapabilityState, 0)
	for rows.Next() {
		var s storegen.CapabilityState
		if err := rows.Scan(&s.ItemID, &s.CapabilityKey, &s.Value, &s.Source, &s.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

func (h *Handler) ListAllStates(ctx context.Context) ([]storegen.CapabilityState, error) {
	hh := pgUUID(itemstore.HouseholdFrom(ctx))
	rows, err := h.pool.Query(ctx, `
		SELECT cs.item_id, cs.capability_key, cs.value, cs.source, cs.updated_at
		FROM capability_state cs
		JOIN item i ON i.id = cs.item_id
		WHERE i.household_id = $1
		ORDER BY cs.item_id, cs.capability_key
	`, hh)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]storegen.CapabilityState, 0)
	for rows.Next() {
		var s storegen.CapabilityState
		if err := rows.Scan(&s.ItemID, &s.CapabilityKey, &s.Value, &s.Source, &s.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, rows.Err()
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

func insertCommandWithHousehold(
	ctx context.Context,
	tx pgx.Tx,
	hh pgtype.UUID,
	reqID, itemID pgtype.UUID,
	capKey pgtype.Text,
	target []byte,
	status, source string,
	createdBy pgtype.UUID,
) error {
	_, err := tx.Exec(ctx, `
		INSERT INTO command_log (request_id, household_id, item_id, capability_key, target, status, source, created_by)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
	`, reqID, hh, itemID, capKey, target, status, source, createdBy)
	return err
}

func (h *Handler) Handle(ctx context.Context, command Command) (CommandResult, error) {
	q := storegen.New(h.pool)
	hhID := itemstore.HouseholdFrom(ctx)
	hhPG := pgUUID(hhID)
	requestID := pgUUID(command.RequestID)
	existing, err := q.GetCommandByRequestID(ctx, requestID)
	switch {
	case err == nil:
		if existing.Status == "ok" {
			return replayOK(ctx, q, command, existing)
		}
		return CommandResult{}, &CommandError{Code: replayErrorCode(existing), Message: text(existing.Error)}
	case !errors.Is(err, pgx.ErrNoRows):
		return CommandResult{}, err
	}

	var item storegen.Item
	err = h.pool.QueryRow(ctx, `
		SELECT id, type_key, name, room_hash, x, y, rotation, status, attrs, wall_id, wall_offset, updated_at
		FROM item
		WHERE id = $1 AND household_id = $2
	`, pgUUID(command.ItemID), hhPG).Scan(
		&item.ID, &item.TypeKey, &item.Name, &item.RoomHash, &item.X, &item.Y,
		&item.Rotation, &item.Status, &item.Attrs, &item.WallID, &item.WallOffset, &item.UpdatedAt,
	)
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
		if err := insertCommandWithHousehold(ctx, tx, hhPG, requestID, pgUUID(command.ItemID), pgText(command.CapabilityKey), target, "rejected", source, pgUUID(command.CreatedBy)); err != nil {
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
	// - 手动命令：先落让位记录，让并发自动策略立即让位；命令失败时回滚到之前的记录，
	//   「点了但设备没响应」不能占据窗口去压后续自动策略。
	// - 自动策略命令：检查是否仍在 30 分钟让位窗口内且未触发环境突变解除，受抑则拒绝并留痕。
	var (
		manualAt        time.Time
		manualBaseline  policy.EnvReadings
		manualHasEnv    bool
		manualPrevious  YieldEntry
		manualHadPrev   bool
		manualRecorded  bool
		manualCommitted bool
	)
	if h.yields != nil {
		now := h.yields.Now()
		if source == "manual" {
			manualAt = now
			manualBaseline, manualHasEnv = readRoomEnvReadings(ctx, h.pool, item.RoomHash, false)
			manualPrevious, manualHadPrev = h.yields.Get(command.ItemID, command.CapabilityKey)
			h.yields.RecordManual(command.ItemID, command.CapabilityKey, manualBaseline, manualHasEnv, manualAt)
			manualRecorded = true
			defer func() {
				if manualRecorded && !manualCommitted {
					if manualHadPrev {
						h.yields.RecordManual(command.ItemID, command.CapabilityKey,
							manualPrevious.Baseline, manualPrevious.HasBaseline, manualPrevious.ManualAt)
					} else {
						h.yields.Clear(command.ItemID, command.CapabilityKey)
					}
				}
			}()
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
					if err := insertCommandWithHousehold(ctx, tx, hhPG, requestID, pgUUID(command.ItemID), pgText(command.CapabilityKey), target, "rejected", source, pgUUID(command.CreatedBy)); err != nil {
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
	if err := insertCommandWithHousehold(ctx, tx, hhPG, requestID, pgUUID(command.ItemID), pgText(command.CapabilityKey), target, "failed", source, pgUUID(command.CreatedBy)); err != nil {
		return CommandResult{}, err
	}

	binding := bindingOf(item.Attrs)
	if len(binding) > 0 && hhID != itemstore.DefaultHouseholdID {
		if _, hasHH := binding["householdId"]; !hasHH {
			binding["householdId"] = hhID.String()
		}
	}

	execCtx, cancel := context.WithTimeout(ctx, h.timeout)
	defer cancel()
	value, dispatchErr := h.adapter.Dispatch(execCtx, device.Command{
		RequestID: command.RequestID, ItemID: command.ItemID,
		CapabilityKey: command.CapabilityKey, Value: command.Value, Source: source,
		Driver: typ.Driver.String, Binding: binding,
	})
	if dispatchErr != nil {
		status := "failed"
		code := "DEVICE_UNAVAILABLE"
		message := "设备不可用"
		var validationErr *device.ValidationError
		switch {
		case errors.As(dispatchErr, &validationErr):
			// 驱动在进协议前就判定配置/能力不合法：是 400，不是 503。
			status = "rejected"
			code = "VALIDATION_FAILED"
			message = validationErr.Message
		case errors.Is(dispatchErr, device.ErrTimeout):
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

	// 能回读的驱动返回 ReportedValue：状态/历史/广播的来源是 device 实测值，
	// 而不是「命令已发送」的执行者来源。只发不读的驱动仍沿用 manual/automation。
	reported := false
	if reportedValue, ok := value.(device.ReportedValue); ok {
		value = reportedValue.Value
		reported = true
	}
	stateSource := source
	if reported {
		stateSource = "device"
	}

	valueJSON, _ := json.Marshal(value)
	completedAt := time.Now()
	if err := txq.UpsertState(ctx, storegen.UpsertStateParams{
		ItemID: pgUUID(command.ItemID), CapabilityKey: command.CapabilityKey,
		Value: valueJSON, Source: stateSource, UpdatedAt: pgTime(completedAt),
	}); err != nil {
		return CommandResult{}, err
	}
	if err := txq.InsertHistory(ctx, storegen.InsertHistoryParams{
		ItemID: pgUUID(command.ItemID), CapabilityKey: command.CapabilityKey,
		Value: valueJSON, Source: stateSource, RecordedAt: pgTime(completedAt),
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
	if manualRecorded {
		manualCommitted = true
	}
	if h.broadcaster != nil {
		h.broadcaster.Broadcast(StateMessage{
			HouseholdID: hhID,
			ItemID:      command.ItemID, CapabilityKey: command.CapabilityKey,
			Value: value, Source: stateSource, UpdatedAt: completedAt,
		})
	}
	return CommandResult{RequestID: command.RequestID, Status: "ok", Value: value}, nil
}

type CommandError struct {
	Code    string
	Message string
}

func (e *CommandError) Error() string { return e.Message }

// replayOK 返回首次成功命令的幂等结果。
//
// 回读驱动可能返回与 target 不同的实测值（例如按协议档位收敛），而 command_log
// 只存 target。重放时优先读当前 capability_state，至少不会退回 target；
// 若两次请求之间状态被别的命令更新，返回的是更新后的已确认值（当前实现不持久化
// 首次结果，严格幂等需要额外的结果列/表，本 spec 不新增迁移）。状态读不到再退回 target。
func replayOK(ctx context.Context, q *storegen.Queries, command Command, existing storegen.GetCommandByRequestIDRow) (CommandResult, error) {
	var value any
	found := false
	if existing.ItemID.Valid && existing.CapabilityKey.Valid {
		if state, err := q.GetState(ctx, storegen.GetStateParams{
			ItemID:        existing.ItemID,
			CapabilityKey: existing.CapabilityKey.String,
		}); err == nil {
			if err := json.Unmarshal(state.Value, &value); err == nil {
				found = true
			}
		}
	}
	if !found {
		if err := json.Unmarshal(existing.Target, &value); err != nil {
			return CommandResult{}, err
		}
	}
	return CommandResult{RequestID: command.RequestID, Status: "ok", Value: value}, nil
}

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
