package control

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/policy"
	itemstore "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
	storegen "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store/gen"
)

var (
	ErrModeNotFound       = errors.New("场景不存在")
	ErrModeDisabled       = errors.New("场景已停用，无法执行")
	ErrRunNotFound        = errors.New("执行记录不存在")
	ErrModeAlreadyRunning = errors.New("场景正在执行中，当前配置为忽略重复触发")
	ErrRunModeUnsupported = errors.New("当前版本暂不支持该并发模式（仅支持 restart 与 single）")
)

const (
	DefaultMaxRunDuration = 5 * time.Minute

	GuardNodeID = "__guard__"

	RunStatusRunning   = "running"
	RunStatusOK        = "ok"
	RunStatusFailed    = "failed"
	RunStatusCancelled = "cancelled"

	StepStatusPending = "pending"
	StepStatusRunning = "running"
	StepStatusOK      = "ok"
	StepStatusFailed  = "failed"
	StepStatusSkipped = "skipped"
)

// RunStepMessage 是经由 WS 广播的单个步骤进度事件，与 04-详细设计说明书 §3.2 对应。
type RunStepMessage struct {
	HouseholdID uuid.UUID
	RunID       uuid.UUID
	NodeID      string
	Path        string
	Alias       string
	Status      string
	Error       string
	Note        string
	RunStatus   string
	StartedAt   *time.Time
	FinishedAt  *time.Time
}

type RunStepBroadcaster interface {
	BroadcastRunStep(RunStepMessage)
}

type ModeCondition struct {
	ItemID     uuid.UUID `json:"itemId"`
	Capability string    `json:"capability"`
	Op         string    `json:"op"`
	Value      any       `json:"value"`
}

type ModeGuard struct {
	All []ModeCondition `json:"all,omitempty"`
	Any []ModeCondition `json:"any,omitempty"`
}

type ModeDefaults struct {
	ContinueOnError bool `json:"continueOnError"`
}

type ModeNode struct {
	NodeID          string     `json:"nodeId"`
	Type            string     `json:"type"`
	Alias           string     `json:"alias,omitempty"`
	Enabled         *bool      `json:"enabled,omitempty"`
	ContinueOnError *bool      `json:"continueOnError,omitempty"`
	ItemID          *uuid.UUID `json:"itemId,omitempty"`
	Capability      string     `json:"capability,omitempty"`
	Value           any        `json:"value,omitempty"`
	ValueFrom       string     `json:"valueFrom,omitempty"`
	Ms              int        `json:"ms,omitempty"`
	When            *ModeGuard `json:"when,omitempty"`
	Then            []ModeNode `json:"then,omitempty"`
	Else            []ModeNode `json:"else,omitempty"`
}

type ModeDefinition struct {
	Version  int           `json:"version"`
	Guard    *ModeGuard    `json:"guard,omitempty"`
	Defaults *ModeDefaults `json:"defaults,omitempty"`
	Steps    []ModeNode    `json:"steps"`
}

type RunDetail struct {
	Run    storegen.Run
	Steps  []storegen.RunStep
	Reason string
}

type branchCondition struct {
	guard   *ModeGuard
	matched bool
}
type stackFrame struct {
	node     ModeNode
	path     string
	branches []branchCondition
}

type ModeRunner struct {
	pool           *pgxpool.Pool
	commands       CommandHandler
	broadcaster    RunStepBroadcaster
	simEnv         *SimEnvStore
	authorize      Authorizer
	maxRunDuration time.Duration

	// Local handles only shorten in-process waits. Database rows arbitrate
	// ownership, restart and cancellation across revisions.
	mu     sync.Mutex
	active map[uuid.UUID]context.CancelFunc
}

func NewModeRunner(pool *pgxpool.Pool, commands CommandHandler, broadcaster RunStepBroadcaster) *ModeRunner {
	return &ModeRunner{pool: pool, commands: commands, broadcaster: broadcaster, simEnv: NewSimEnvStore(), maxRunDuration: DefaultMaxRunDuration, active: make(map[uuid.UUID]context.CancelFunc)}
}

func (r *ModeRunner) SetSimEnv(env *SimEnvStore) {
	if env != nil {
		r.simEnv = env
	}
}

func (r *ModeRunner) SetYields(store *YieldStore) {
	if h, ok := r.commands.(interface{ SetYields(*YieldStore) }); ok {
		h.SetYields(store)
	}
}

// SetMaxRunDuration 允许测试注入短超时，默认 5 分钟。
func (r *ModeRunner) SetMaxRunDuration(d time.Duration) {
	if d > 0 {
		r.maxRunDuration = d
	}
}

func (r *ModeRunner) ListModes(ctx context.Context) ([]storegen.Mode, error) {
	if itemstore.Restricted(ctx) {
		return nil, ErrForbidden
	}
	hh := pgUUID(itemstore.HouseholdFrom(ctx))
	rows, err := r.pool.Query(ctx, `
		SELECT id, name, definition, run_mode, enabled, created_by, created_at, updated_at
		FROM mode
		WHERE household_id = $1
		ORDER BY created_at, id
	`, hh)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]storegen.Mode, 0)
	for rows.Next() {
		var m storegen.Mode
		if err := rows.Scan(&m.ID, &m.Name, &m.Definition, &m.RunMode, &m.Enabled, &m.CreatedBy, &m.CreatedAt, &m.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

func (r *ModeRunner) GetMode(ctx context.Context, id uuid.UUID) (storegen.Mode, error) {
	if itemstore.Restricted(ctx) {
		return storegen.Mode{}, ErrForbidden
	}
	hh := pgUUID(itemstore.HouseholdFrom(ctx))
	var m storegen.Mode
	err := r.pool.QueryRow(ctx, `
		SELECT id, name, definition, run_mode, enabled, created_by, created_at, updated_at
		FROM mode
		WHERE id = $1 AND household_id = $2
	`, pgUUID(id), hh).Scan(&m.ID, &m.Name, &m.Definition, &m.RunMode, &m.Enabled, &m.CreatedBy, &m.CreatedAt, &m.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return storegen.Mode{}, ErrModeNotFound
	}
	return m, err
}

type ModeWriteInput struct {
	Name       string
	Definition json.RawMessage
	RunMode    string
	Enabled    bool
	CreatedBy  uuid.UUID
}

func normalizeModeWriteInput(in ModeWriteInput) (ModeWriteInput, error) {
	in.Name = strings.TrimSpace(in.Name)
	if in.Name == "" || len([]rune(in.Name)) > 64 {
		return in, fmt.Errorf("%w: 场景名称不能为空且不超过 64 字", ErrModeValidation)
	}
	if in.RunMode == "" {
		in.RunMode = "restart"
	}
	switch in.RunMode {
	case "single", "restart", "queued", "parallel":
	default:
		return in, fmt.Errorf("%w: 不支持的 runMode %q", ErrModeValidation, in.RunMode)
	}
	return in, nil
}

func isUniqueViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505"
}

func (r *ModeRunner) CreateMode(ctx context.Context, in ModeWriteInput) (storegen.Mode, error) {
	if itemstore.Restricted(ctx) {
		return storegen.Mode{}, ErrForbidden
	}
	in, err := normalizeModeWriteInput(in)
	if err != nil {
		return storegen.Mode{}, err
	}
	if err := ValidateModeDefinition(ctx, r.pool, in.Definition); err != nil {
		return storegen.Mode{}, err
	}
	hh := pgUUID(itemstore.HouseholdFrom(ctx))
	now := pgTime(time.Now())
	var m storegen.Mode
	err = r.pool.QueryRow(ctx, `
		INSERT INTO mode (household_id, name, definition, run_mode, enabled, created_by, created_at, updated_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
		RETURNING id, name, definition, run_mode, enabled, created_by, created_at, updated_at
	`, hh, in.Name, in.Definition, in.RunMode, in.Enabled, pgUUID(in.CreatedBy), now).Scan(
		&m.ID, &m.Name, &m.Definition, &m.RunMode, &m.Enabled, &m.CreatedBy, &m.CreatedAt, &m.UpdatedAt,
	)
	if err != nil {
		if isUniqueViolation(err) {
			return storegen.Mode{}, ErrModeNameConflict
		}
		return storegen.Mode{}, err
	}
	return m, nil
}

func (r *ModeRunner) UpdateMode(ctx context.Context, id uuid.UUID, in ModeWriteInput) (storegen.Mode, error) {
	if itemstore.Restricted(ctx) {
		return storegen.Mode{}, ErrForbidden
	}
	in, err := normalizeModeWriteInput(in)
	if err != nil {
		return storegen.Mode{}, err
	}
	if err := ValidateModeDefinition(ctx, r.pool, in.Definition); err != nil {
		return storegen.Mode{}, err
	}
	hh := pgUUID(itemstore.HouseholdFrom(ctx))
	var m storegen.Mode
	tx, err := r.pool.Begin(ctx)
	if err != nil {
		return storegen.Mode{}, err
	}
	defer tx.Rollback(ctx)
	err = tx.QueryRow(ctx, `
		UPDATE mode
		SET name = $2, definition = $3, run_mode = $4, enabled = $5, updated_at = clock_timestamp()
		WHERE id = $1 AND household_id = $6
		RETURNING id, name, definition, run_mode, enabled, created_by, created_at, updated_at
	`, pgUUID(id), in.Name, in.Definition, in.RunMode, in.Enabled, hh).Scan(
		&m.ID, &m.Name, &m.Definition, &m.RunMode, &m.Enabled, &m.CreatedBy, &m.CreatedAt, &m.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return storegen.Mode{}, ErrModeNotFound
		}
		if isUniqueViolation(err) {
			return storegen.Mode{}, ErrModeNameConflict
		}
		return storegen.Mode{}, err
	}
	ids, err := stopModeRuns(ctx, tx, id, "场景已变更或停用，已停止余下步骤")
	if err != nil {
		return storegen.Mode{}, err
	}
	if err = tx.Commit(ctx); err != nil {
		return storegen.Mode{}, err
	}
	for _, id := range ids {
		r.interrupt(id)
	}
	return m, nil
}

func (r *ModeRunner) GetRun(ctx context.Context, runID uuid.UUID) (RunDetail, error) {
	if itemstore.Restricted(ctx) {
		return RunDetail{}, ErrForbidden
	}
	var stale bool
	hh := pgUUID(itemstore.HouseholdFrom(ctx))
	q := storegen.New(r.pool)
	var run storegen.Run
	err := r.pool.QueryRow(ctx, `
		SELECT id, mode_id, status, definition_snapshot, triggered_by, source, started_at, finished_at,
 status='running' AND coalesce(deadline_at,started_at+interval '5 minutes')<clock_timestamp()-interval '5 seconds'
		FROM run
		WHERE id = $1 AND household_id = $2
	`, pgUUID(runID), hh).Scan(
		&run.ID, &run.ModeID, &run.Status, &run.DefinitionSnapshot,
		&run.TriggeredBy, &run.Source, &run.StartedAt, &run.FinishedAt, &stale,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return RunDetail{}, ErrRunNotFound
	}
	if err != nil {
		return RunDetail{}, err
	}
	if stale {
		if err := r.endOutstanding(ctx, runID, RunStatusFailed, "执行超时或实例中断，请核对设备后重试"); err != nil {
			return RunDetail{}, err
		}
		return r.GetRun(ctx, runID)
	}
	steps, err := q.ListRunSteps(ctx, pgUUID(runID))
	if err != nil {
		return RunDetail{}, err
	}
	return RunDetail{Run: run, Steps: steps, Reason: deriveRunReason(run.Status, steps)}, nil
}

func deriveRunReason(status string, steps []storegen.RunStep) string {
	for _, st := range steps {
		if st.NodeID == GuardNodeID && st.Error.Valid && st.Error.String != "" {
			return st.Error.String
		}
	}
	if status != RunStatusRunning {
		for _, st := range steps {
			if (st.Status == StepStatusFailed || st.Status == StepStatusSkipped) && st.Error.Valid && st.Error.String != "" {
				return st.Error.String
			}
		}
	}
	return ""
}

func (r *ModeRunner) Advance(ctx context.Context, runID uuid.UUID) error {
	ctx, cancel := context.WithTimeout(ctx, r.maxRunDuration)
	defer cancel()
	readCtx, done := context.WithTimeout(context.WithoutCancel(ctx), finishTimeout)
	defer done()
	detail, err := r.GetRun(readCtx, runID)
	if err != nil || detail.Run.Status != RunStatusRunning {
		return err
	}
	tag, err := r.pool.Exec(readCtx, `UPDATE run SET executor_id=$3 WHERE id=$1 AND household_id=$2 AND status='running' AND executor_id IS NULL`, runID, itemstore.HouseholdFrom(ctx), uuid.New())
	if err != nil || tag.RowsAffected() != 1 {
		return err
	}
	done()
	var def struct {
		ModeDefinition
		Targets map[string]string `json:"_controlTargets"`
	}
	if err = json.Unmarshal(detail.Run.DefinitionSnapshot, &def); err != nil {
		return err
	}
	if def.Targets == nil {
		return r.endOutstanding(ctx, runID, RunStatusFailed, "历史场景缺少设备版本，请重新预览后执行")
	}
	actor := uuid.UUID(detail.Run.TriggeredBy.Bytes)
	if !detail.Run.TriggeredBy.Valid || actor == uuid.Nil {
		return ErrForbidden
	}
	defaultContinue := def.Defaults != nil && def.Defaults.ContinueOnError
	completed := make(map[string]bool)
	for _, st := range detail.Steps {
		completed[st.NodeID] = st.Status == StepStatusOK || st.Status == StepStatusFailed || st.Status == StepStatusSkipped
	}
	stack := pushChildren(nil, def.Steps, "", nil)
	for len(stack) > 0 {
		frame := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		n := frame.node
		if completed[n.NodeID] {
			continue
		}
		started := time.Now()
		step := RunStepMessage{HouseholdID: itemstore.HouseholdFrom(ctx), RunID: runID, NodeID: n.NodeID, Path: frame.path, Alias: n.Alias, StartedAt: &started, Status: StepStatusRunning, RunStatus: RunStatusRunning}
		var branch []ModeNode
		abort := false
		if n.Enabled != nil && !*n.Enabled {
			step.Status = StepStatusSkipped
			step.Error = "步骤已禁用"
		} else if ctx.Err() == nil {
			if err := r.saveAndBroadcast(ctx, step, nil); err != nil {
				return err
			}
			step.Status = StepStatusOK
			switch n.Type {
			case "delay":
				timer := time.NewTimer(time.Duration(n.Ms) * time.Millisecond)
				select {
				case <-timer.C:
				case <-ctx.Done():
					timer.Stop()
				}
			case "choose":
				matched, reason, known := r.evaluateGuard(ctx, n.When, actor, def.Targets)
				if known {
					if matched {
						branch = n.Then
					} else {
						branch = n.Else
					}
				}
				if len(branch) > 0 {
					conditions := append(append([]branchCondition(nil), frame.branches...), branchCondition{n.When, matched})
					stack = pushChildren(stack, branch, frame.path, conditions)
				} else {
					step.Status = StepStatusSkipped
					step.Error = reason
				}
			case "action":
				// Re-evaluate the selected branch as well as the top-level guard.
				// Never switch to an unpreviewed branch on missing or stale data.
				recheck := func(ctx context.Context) error {
					if valid, reason, _ := r.evaluateGuard(ctx, def.Guard, actor, def.Targets); !valid {
						return conflict(reason)
					}
					for _, b := range frame.branches {
						matched, _, known := r.evaluateGuard(ctx, b.guard, actor, def.Targets)
						if !known || matched != b.matched {
							return conflict("分支条件已变化或读数失效，已停止")
						}
					}
					return nil
				}
				switch err := recheck(ctx); {
				case err != nil:
					step.Status, step.Error, abort = StepStatusSkipped, err.Error(), true
				case n.ItemID == nil:
					step.Status, step.Error, abort = StepStatusFailed, "缺少目标设备", true
				case n.ValueFrom == "comfort":
					step.Status, step.Error, step.Note, abort = r.executeComfortAction(ctx, runID, n, actor, defaultContinue, recheck)
				default:
					req := uuid.NewSHA1(uuid.NameSpaceOID, []byte(runID.String()+":"+n.NodeID))
					_, err := r.commands.Handle(ctx, Command{RunID: runID, RequestID: req, ItemID: *n.ItemID, CapabilityKey: n.Capability, Value: n.Value, Source: "automation", CreatedBy: actor, BeforeDispatch: recheck})
					if err != nil {
						var ce *CommandError
						step.Status, step.Error, abort = StepStatusFailed, "设备操作失败", !shouldContinue(n, defaultContinue)
						if errors.As(err, &ce) {
							step.Error = ce.Message
							switch ce.Code {
							case "NOT_FOUND":
								step.Status, step.Error, abort = StepStatusSkipped, "引用的设备已被删除，已跳过", false
							case "CONFLICT":
								step.Status = StepStatusSkipped
							case "FORBIDDEN", "DEVICE_TIMEOUT":
								abort = true
							}
						}
					}
				}
			default:
				step.Status, step.Error, abort = StepStatusFailed, "不支持的节点类型", true
			}
		}
		finished := time.Now()
		step.FinishedAt = &finished
		switch {
		case errors.Is(ctx.Err(), context.DeadlineExceeded):
			branch = nil
			step.Status, step.Error, step.RunStatus = StepStatusFailed, "timeout，执行超时，请核对已发指令", RunStatusFailed
		case ctx.Err() != nil:
			branch = nil
			step.Status, step.Error, step.RunStatus = StepStatusSkipped, "执行已取消", RunStatusCancelled
		case abort:
			step.RunStatus = RunStatusFailed
		case len(stack) == 0:
			step.RunStatus = RunStatusOK
		}
		if err := r.saveAndBroadcast(ctx, step, branch); err != nil {
			return err
		}
		completed[n.NodeID] = true
		if step.RunStatus != RunStatusRunning {
			return nil
		}
	}
	return r.endOutstanding(ctx, runID, RunStatusOK, "已执行")
}
func pushChildren(stack []stackFrame, nodes []ModeNode, prefix string, conditions []branchCondition) []stackFrame {
	for i := len(nodes) - 1; i >= 0; i-- {
		p := fmt.Sprintf("%03d", i)
		if prefix != "" {
			p = prefix + "." + p
		}
		stack = append(stack, stackFrame{node: nodes[i], path: p, branches: conditions})
	}
	return stack
}

func shouldContinue(node ModeNode, defaultContinue bool) bool {
	if node.ContinueOnError != nil {
		return *node.ContinueOnError
	}
	return defaultContinue
}

func (r *ModeRunner) evaluateGuard(ctx context.Context, g *ModeGuard, actor uuid.UUID, versions map[string]string) (bool, string, bool) {
	if g == nil {
		return true, "", true
	}
	for _, c := range g.All {
		ok, reason, known := r.evaluateCondition(ctx, c, actor, versions)
		if !ok {
			return false, reason, known
		}
	}
	if len(g.Any) == 0 {
		return true, "", true
	}
	known := true
	var reasons []string
	for _, c := range g.Any {
		ok, reason, valid := r.evaluateCondition(ctx, c, actor, versions)
		if ok {
			return true, "", true
		}
		known = known && valid
		reasons = append(reasons, reason)
	}
	return false, strings.Join(reasons, "；"), known
}

func (r *ModeRunner) evaluateCondition(ctx context.Context, cond ModeCondition, actor uuid.UUID, versions map[string]string) (bool, string, bool) {
	if !itemstore.CanViewItem(ctx, cond.ItemID) || r.authorize != nil && r.authorize(ctx, actor, cond.ItemID, cond.Capability, nil) != nil {
		return false, "无权读取守卫条件", false
	}
	var label, stamp string
	var encoded []byte
	var stale bool
	err := r.pool.QueryRow(ctx, `SELECT i.name,s.value,left(i.type_key,7)='sensor_' AND (
     s.source<>'device' OR s.updated_at NOT BETWEEN now()-interval '60 seconds' AND now()+interval '2 seconds'
     OR coalesce(d.simulated_until<=now(),false)),`+targetDigest+`
  FROM capability_state s JOIN item i ON s.item_id=i.id
  JOIN item_type t ON t.key=i.type_key
  LEFT JOIN control_device d ON d.item_id=i.id
  WHERE i.household_id=$1 AND i.id=$2 AND s.capability_key=$3`, itemstore.HouseholdFrom(ctx), cond.ItemID, cond.Capability).Scan(&label, &encoded, &stale, &stamp)
	if err != nil {
		return false, "守卫条件读数缺失或不可用", false
	}
	if versions[cond.ItemID.String()] != stamp {
		return false, "守卫条件所用设备已变更", false
	}
	if stale {
		return false, "守卫条件读数已过期", false
	}
	var actual any
	if json.Unmarshal(encoded, &actual) != nil || actual == nil || actual == "unavailable" {
		return false, "守卫条件读数缺失或不可用", false
	}
	ok, err := compareValues(actual, cond.Op, cond.Value)
	if err != nil {
		return false, "守卫条件读数无法比较", false
	}
	if !ok {
		return false, fmt.Sprintf("「%s」的 %s 不满足条件", label, cond.Capability), true
	}
	return true, "", true
}

func compareValues(actual any, op string, expected any) (bool, error) {
	aNum, aIsNum := toFloat64(actual)
	eNum, eIsNum := toFloat64(expected)
	if aIsNum && eIsNum {
		switch op {
		case "==":
			return aNum == eNum, nil
		case "!=":
			return aNum != eNum, nil
		case ">":
			return aNum > eNum, nil
		case ">=":
			return aNum >= eNum, nil
		case "<":
			return aNum < eNum, nil
		case "<=":
			return aNum <= eNum, nil
		default:
			return false, fmt.Errorf("不支持的运算符 %s", op)
		}
	}
	switch actual.(type) {
	case bool, string:
		if fmt.Sprintf("%T", actual) != fmt.Sprintf("%T", expected) {
			return false, errors.New("读数类型不匹配")
		}
	default:
		return false, errors.New("无效读数")
	}
	switch op {
	case "==":
		return actual == expected, nil
	case "!=":
		return actual != expected, nil
	default:
		return false, fmt.Errorf("非数值类型不支持运算符 %s", op)
	}
}

func toFloat64(v any) (float64, bool) {
	switch n := v.(type) {
	case float64:
		return n, true
	case float32:
		return float64(n), true
	case int:
		return float64(n), true
	case int32:
		return float64(n), true
	case int64:
		return float64(n), true
	case json.Number:
		f, err := n.Float64()
		return f, err == nil
	default:
		return 0, false
	}
}

// executeComfortAction 收集房间温湿度与空调当前状态，调用纯策略层 EvaluateComfort，并按决策下发指令。
func (r *ModeRunner) executeComfortAction(
	ctx context.Context,
	runID uuid.UUID,
	node ModeNode,
	triggeredBy uuid.UUID,
	defaultContinue bool,
	recheck func(context.Context) error,
) (status, errMsg, note string, abort bool) {
	var room pgtype.Text
	var zone string
	err := r.pool.QueryRow(ctx, "SELECT i.room_hash,h.time_zone FROM item i JOIN household h ON h.id=i.household_id WHERE i.id=$1 AND i.household_id=$2 AND i.type_key='ac'", *node.ItemID, itemstore.HouseholdFrom(ctx)).Scan(&room, &zone)
	if errors.Is(err, pgx.ErrNoRows) {
		return StepStatusSkipped, "引用的设备已被删除，已跳过", "", false
	}
	if err != nil {
		return StepStatusFailed, "读取空调失败", "", !shouldContinue(node, defaultContinue)
	}

	indoorTemp, indoorRH := r.readRoomTempHumidity(ctx, room)
	acStates, err := r.commands.ListStates(ctx, *node.ItemID)
	if err != nil {
		return StepStatusFailed, "读取空调状态失败", "", true
	}
	var currentOn bool
	var currentMode string
	var currentTarget *float64
	var lastSwitchAt *time.Time
	for _, st := range acStates {
		var v any
		if err := json.Unmarshal(st.Value, &v); err != nil {
			continue
		}
		switch st.CapabilityKey {
		case "on":
			if b, ok := v.(bool); ok {
				currentOn = b
			}
			if st.UpdatedAt.Valid {
				t := st.UpdatedAt.Time
				lastSwitchAt = &t
			}
		case "mode":
			if s, ok := v.(string); ok {
				currentMode = s
			}
		case "target_temp":
			if f, ok := toFloat64(v); ok {
				currentTarget = &f
			}
		}
	}

	now := time.Now()
	if loc, err := time.LoadLocation(zone); err == nil {
		now = now.In(loc)
	}
	env := r.simEnv.Scoped(ctx).Get(now)
	// 若用户刚刚通过 /api/sim/env 切换了季节或室外环境，不受旧季节的 60 秒最小切换间隔阻塞。
	effectiveLastSwitch := lastSwitchAt
	if lastSwitchAt != nil && !env.UpdatedAt.IsZero() && env.UpdatedAt.After(*lastSwitchAt) {
		effectiveLastSwitch = nil
	}
	dec := policy.EvaluateComfort(policy.ComfortInput{
		Season:          env.EffectiveSeason,
		IndoorTemp:      indoorTemp,
		IndoorHumidity:  indoorRH,
		OutdoorTemp:     env.OutdoorTemp,
		OutdoorHumidity: env.OutdoorHumidity,
		CurrentOn:       currentOn,
		CurrentMode:     currentMode,
		CurrentTarget:   currentTarget,
		LastSwitchAt:    effectiveLastSwitch,
		Now:             now,
	})

	switch dec.Action {
	case policy.ComfortActionWait:
		return StepStatusSkipped, dec.Reason, dec.Reason, false
	case policy.ComfortActionHold:
		return StepStatusOK, "", dec.Reason, false
	case policy.ComfortActionNatural:
		if currentOn {
			reqID := uuid.NewSHA1(uuid.NameSpaceOID, []byte(runID.String()+":"+node.NodeID+":on"))
			if _, cmdErr := r.commands.Handle(ctx, Command{
				RequestID: reqID, RunID: runID, ItemID: *node.ItemID, CapabilityKey: "on", Value: false, Source: "automation", CreatedBy: triggeredBy, BeforeDispatch: recheck,
			}); cmdErr != nil {
				return StepStatusFailed, cmdErr.Error(), dec.Reason, !shouldContinue(node, defaultContinue)
			}
		}
		return StepStatusOK, "", dec.Reason, false
	case policy.ComfortActionCool, policy.ComfortActionHeat:
		cmds := []struct {
			suffix string
			key    string
			val    any
		}{
			{"mode", "mode", dec.ACMode},
			{"target_temp", "target_temp", *dec.TargetTemp},
		}
		// 仅在状态确实需要从关变为开时下发 on=true，避免无意义刷新 on.updated_at 重置 60 秒计时器
		if !currentOn {
			cmds = append(cmds, struct {
				suffix string
				key    string
				val    any
			}{"on", "on", true})
		}
		for _, c := range cmds {
			reqID := uuid.NewSHA1(uuid.NameSpaceOID, []byte(runID.String()+":"+node.NodeID+":"+c.suffix))
			if _, cmdErr := r.commands.Handle(ctx, Command{
				RequestID: reqID, RunID: runID, ItemID: *node.ItemID, CapabilityKey: c.key, Value: c.val, Source: "automation", CreatedBy: triggeredBy, BeforeDispatch: recheck,
			}); cmdErr != nil {
				return StepStatusFailed, cmdErr.Error(), dec.Reason, !shouldContinue(node, defaultContinue)
			}
		}
		return StepStatusOK, "", dec.Reason, false
	default:
		return StepStatusOK, "", dec.Reason, false
	}

}
func (r *ModeRunner) readRoomTempHumidity(ctx context.Context, roomHash pgtype.Text) (*float64, *float64) {
	readings, _ := readRoomEnvReadings(ctx, r.pool, roomHash)
	return readings.Temperature, readings.Humidity
}

func stepParams(msg RunStepMessage) storegen.UpsertRunStepParams {
	var startPG, finishPG pgtype.Timestamptz
	if msg.StartedAt != nil {
		startPG = pgTime(*msg.StartedAt)
	}
	if msg.FinishedAt != nil {
		finishPG = pgTime(*msg.FinishedAt)
	}
	return storegen.UpsertRunStepParams{
		RunID:      pgUUID(msg.RunID),
		NodeID:     msg.NodeID,
		Path:       msg.Path,
		Alias:      pgText(msg.Alias),
		Status:     msg.Status,
		Error:      pgText(msg.Error),
		Note:       pgText(msg.Note),
		StartedAt:  startPG,
		FinishedAt: finishPG,
	}
}
func (r *ModeRunner) saveAndBroadcast(ctx context.Context, msg RunStepMessage, children []ModeNode) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), finishTimeout)
	defer cancel()
	tx, err := r.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var active bool
	err = tx.QueryRow(ctx, `SELECT status='running' FROM run WHERE id=$1 AND household_id=$2 FOR UPDATE`, msg.RunID, itemstore.HouseholdFrom(ctx)).Scan(&active)
	if err != nil {
		return err
	}
	if !active {
		return errRunEnded
	}
	q := storegen.New(tx)
	if _, err = q.UpsertRunStep(ctx, stepParams(msg)); err != nil {
		return err
	}
	for j, child := range children {
		if _, err = q.UpsertRunStep(ctx, storegen.UpsertRunStepParams{RunID: pgUUID(msg.RunID), NodeID: child.NodeID, Path: fmt.Sprintf("%s.%03d", msg.Path, j), Alias: pgText(child.Alias), Status: StepStatusPending}); err != nil {
			return err
		}
	}
	if msg.RunStatus != RunStatusRunning {
		if err = stopRun(ctx, tx, msg.RunID, msg.RunStatus, "前置步骤未完成，已中止"); err != nil {
			return err
		}
	}
	if err = tx.Commit(ctx); err != nil {
		return err
	}
	if r.broadcaster != nil {
		r.broadcaster.BroadcastRunStep(msg)
	}
	return nil
}
