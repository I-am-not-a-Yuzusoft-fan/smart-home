package control

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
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
	// UserConfirmedAI 仅由服务端可信的 AI 预览确认执行流程设置（禁止客户端声明）。
	// 保留 Source="automation" 与 CreatedBy 审计记录，仅允许覆盖同一用户本人的普通手动接管窗口，
	// 仍严格遵守其他家庭成员接管、显式占用保护、设备安全限流、静音时段与高危校验。
	UserConfirmedAI bool `json:"-"`
	// A single-step recovery is bound to one exact passive takeover.
	ExpectedManualAt  *time.Time `json:"-"`
	CreatedBy         uuid.UUID
	ExpectedUpdatedAt *time.Time
	ExpectUnreported  bool      `json:"-"` // A confirmed initial write must still be the first reading.
	DepartureRoom     string    `json:"-"` // room shown while reviewing an optional departure action
	SimulatorOnly     bool      // internal only. Never infer this from the HTTP request.
	RunID             uuid.UUID // internally generated, never bound directly from an HTTP request
	// Additional server-side permission gate, after receipt commit and before I/O.
	BeforeDispatch func(context.Context) error `json:"-"`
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
	authorize   Authorizer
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
	if itemstore.Restricted(ctx) {
		return nil, ErrForbidden
	}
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
	if !itemstore.CanViewItem(ctx, itemID) {
		return nil, ErrForbidden
	}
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
		if itemstore.CanViewItem(ctx, uuid.UUID(s.ItemID.Bytes)) {
			out = append(out, s)
		}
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
	if !itemstore.CanViewItem(ctx, itemID) {
		return nil, ErrForbidden
	}
	return itemstore.ListStateHistoryRange(ctx, h.pool, itemID, capabilityKey, from, to, limit)
}

// CleanupRetention 按 NFR-16 清理超过 30 天的 state_history 与超过 90 天的 command_log。
func (h *Handler) CleanupRetention(ctx context.Context) (int64, int64, error) {
	return itemstore.CleanupRetention(ctx, h.pool)
}

// Authorizer must check current membership and device permission using the original
// session. A nil value denotes a guard read, never a device write.
type Authorizer func(ctx context.Context, actorID, itemID uuid.UUID, capability string, value any) error

func (h *Handler) SetAuthorizer(auth Authorizer) { h.authorize = auth }

// CapabilitySpec is the writable device schema used for preview and dispatch.
type CapabilitySpec struct {
	Name    string   `json:"name,omitempty"`
	Unit    string   `json:"unit,omitempty"`
	Key     string   `json:"key"`
	Type    string   `json:"type"`
	Min     *float64 `json:"min"`
	Max     *float64 `json:"max"`
	Step    *float64 `json:"step"`
	Options []struct {
		Value string `json:"value"`
		Label string `json:"label,omitempty"`
	} `json:"options"`
	Writable bool `json:"writable"`
}

func (c *CapabilitySpec) Accepts(value any) bool {
	_, _, ok := validateValue(value, c)
	return c.Writable && ok
}

type commandItem struct {
	typeKey, driver string
	stamp           string
	roomHash        pgtype.Text
	attrs           json.RawMessage
	updatedAt       time.Time
	capability      CapabilitySpec
}

// The household comes from the server session. Never trust a householdId in
// attrs.binding, including on the original demonstration household.
func (h *Handler) lookupDevice(ctx context.Context, actor, item uuid.UUID, key string) (commandItem, error) {
	var d commandItem
	var raw []byte
	var kind string
	var member bool
	err := h.pool.QueryRow(ctx, `
 SELECT i.type_key,coalesce(t.driver,''),t.kind,i.room_hash,i.attrs,i.updated_at,t.capabilities,
        EXISTS(SELECT 1 FROM app_user a WHERE a.id=$3 AND a.household_id=i.household_id),`+targetDigest+`
 FROM item i JOIN item_type t ON t.key=i.type_key
 WHERE i.id=$1 AND i.household_id=$2`, item, itemstore.HouseholdFrom(ctx), actor).Scan(&d.typeKey, &d.driver, &kind, &d.roomHash, &d.attrs, &d.updatedAt, &raw, &member, &d.stamp)
	if errors.Is(err, pgx.ErrNoRows) {
		return d, &CommandError{"NOT_FOUND", "物品不存在"}
	}
	if err != nil {
		return d, err
	}
	if !member {
		return d, ErrForbidden
	}
	if kind != "device" {
		return d, &CommandError{"VALIDATION_FAILED", "家具没有设备能力"}
	}
	var specs []CapabilitySpec
	if err = json.Unmarshal(raw, &specs); err != nil {
		return d, err
	}
	for _, sp := range specs {
		if sp.Key == key {
			if !sp.Writable {
				return d, &CommandError{"VALIDATION_FAILED", "能力项不可写"}
			}
			d.capability = sp
			return d, nil
		}
	}
	return d, &CommandError{"VALIDATION_FAILED", "该物品没有此能力项"}
}

func (h *Handler) Handle(ctx context.Context, c Command) (CommandResult, error) {
	if c.CreatedBy == uuid.Nil || !itemstore.CanControlItem(ctx, c.ItemID, c.CapabilityKey, c.Value) {
		return CommandResult{}, ErrForbidden
	}
	if c.Source == "" {
		c.Source = "manual"
	}
	if c.RequestID == uuid.Nil || c.Value == nil || (c.Source != "manual" && c.Source != "automation") {
		return CommandResult{}, &CommandError{"VALIDATION_FAILED", "请求号、来源或目标值无效"}
	}
	d, err := h.lookupDevice(ctx, c.CreatedBy, c.ItemID, c.CapabilityKey)
	if err != nil {
		return CommandResult{}, err
	}
	if h.authorize != nil && h.authorize(ctx, c.CreatedBy, c.ItemID, c.CapabilityKey, c.Value) != nil {
		return CommandResult{}, ErrForbidden
	}
	target, err := json.Marshal(c.Value)
	if err != nil {
		return CommandResult{}, &CommandError{"VALIDATION_FAILED", "目标值无效"}
	}
	// Keep database ownership short. Even a dropped client response cannot undo
	// the receipt reservation, which prevents a second worker from dispatching it.
	ticket, err := h.reserve(ctx, c, d, target)
	if errors.Is(err, errDuplicate) {
		return h.replay(ctx, c, target)
	}
	if err != nil {
		return CommandResult{}, err
	}
	var outcome dispatchOutcome
	if blocked := h.checkDispatch(ctx, c, d, ticket); blocked != nil {
		outcome = dispatchOutcome{status: "rejected", failure: blocked, completedAt: time.Now()}
	} else if ctx.Err() != nil {
		outcome = dispatchOutcome{status: "rejected", failure: &CommandError{"CONFLICT", "请求已取消，未下发"}, completedAt: time.Now()}
	} else {
		execCtx, cancelExec := context.WithTimeout(ctx, h.timeout)
		value, dispatchErr := h.adapter.Dispatch(execCtx, device.Command{
			RequestID: c.RequestID, ItemID: c.ItemID, CapabilityKey: c.CapabilityKey,
			Value: c.Value, Source: c.Source, Driver: d.driver,
			Binding: scopedBinding(bindingOf(d.attrs), itemstore.HouseholdFrom(ctx)),
		})
		cancelExec()
		outcome = classifyDispatch(c, value, dispatchErr)
	}
	// Persist the actual device result even if the browser closed or the
	// scenario was cancelled while the adapter waited for its response.
	finishCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), finishTimeout)
	defer cancel()
	if err := h.finish(finishCtx, c, ticket, outcome); err != nil {
		return CommandResult{}, &CommandError{"DEVICE_TIMEOUT", unknownResult}
	}
	if outcome.failure != nil {
		return CommandResult{}, outcome.failure
	}
	if h.broadcaster != nil {
		h.broadcaster.Broadcast(StateMessage{HouseholdID: itemstore.HouseholdFrom(ctx), ItemID: c.ItemID, CapabilityKey: c.CapabilityKey, Value: outcome.value, Source: outcome.source, UpdatedAt: outcome.completedAt})
	}
	return CommandResult{RequestID: c.RequestID, Status: "ok", Value: outcome.value}, nil
}

type CommandError struct {
	Code    string
	Message string
}

func (e *CommandError) Error() string { return e.Message }

var ErrForbidden = &CommandError{Code: "FORBIDDEN", Message: "当前成员无权访问该操作或授权已失效"}

func scopedBinding(binding device.Binding, hh uuid.UUID) device.Binding {
	if len(binding) == 0 {
		return nil
	}
	scoped := make(device.Binding, len(binding)+1)
	for k, v := range binding {
		scoped[k] = v
	}
	scoped["householdId"] = hh.String()
	return scoped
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

func validateValue(value any, capability *CapabilitySpec) (string, string, bool) {
	switch capability.Type {
	case "bool":
		_, ok := value.(bool)
		if !ok {
			return fmt.Sprintf("「%s」必须是布尔值", capability.Key), "VALIDATION_FAILED", false
		}
	case "number":
		n, ok := value.(float64)
		if !ok || math.IsNaN(n) || math.IsInf(n, 0) {
			return fmt.Sprintf("「%s」必须是数字", capability.Key), "VALIDATION_FAILED", false
		}
		if capability.Min != nil && n < *capability.Min {
			return fmt.Sprintf("「%s」不能小于 %v", capability.Key, *capability.Min), "RANGE_OUT_OF_BOUNDS", false
		}
		if capability.Max != nil && n > *capability.Max {
			return fmt.Sprintf("「%s」不能大于 %v", capability.Key, *capability.Max), "RANGE_OUT_OF_BOUNDS", false
		}
		if capability.Step != nil && *capability.Step > 0 {
			base := 0.0
			if capability.Min != nil {
				base = *capability.Min
			}
			units := (n - base) / *capability.Step
			if math.Abs(units-math.Round(units)) > 1e-6 {
				return fmt.Sprintf("「%s」不符合步长 %v", capability.Key, *capability.Step), "RANGE_OUT_OF_BOUNDS", false
			}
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
