package control

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
	storegen "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store/gen"
)

var errRunEnded = errors.New("执行已结束")
var ErrRunConflict = errors.New("场景或请求记录已变更，请刷新后重新确认")
var ErrHouseholdConfirmation = errors.New("请先确认全家离家，并核对仍在使用的设备")

func (r *ModeRunner) SetAuthorizer(authorize Authorizer) { r.authorize = authorize }

// Check all possible actions up front. Actual commands are checked again at the
// device boundary, including the retained session after a delay.
func (r *ModeRunner) checkTargets(ctx context.Context, actor uuid.UUID, d ModeDefinition, versions map[string]string) error {
	if actor == uuid.Nil || store.Restricted(ctx) {
		return ErrForbidden
	}
	hh := store.HouseholdFrom(ctx)
	var member bool
	if err := r.pool.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM app_user WHERE id=$1 AND household_id=$2)", actor, hh).Scan(&member); err != nil {
		return err
	}
	if !member {
		return ErrForbidden
	}
	kinds := make(map[uuid.UUID]string)
	capture := func(id uuid.UUID) (string, error) {
		if kind, seen := kinds[id]; seen {
			return kind, nil
		}
		var kind, stamp string
		err := r.pool.QueryRow(ctx, `SELECT i.type_key,`+targetDigest+`
 FROM item i JOIN item_type t ON t.key=i.type_key WHERE i.id=$1 AND i.household_id=$2`, id, hh).Scan(&kind, &stamp)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return "", err
		}
		// A deleted target can be skipped. Keep an empty stamp so a later
		// replacement with the same ID cannot be substituted for it.
		versions[id.String()] = stamp
		kinds[id] = kind
		return kind, nil
	}
	guardAllowed := func(g *ModeGuard) error {
		if g == nil {
			return nil
		}
		for _, list := range [][]ModeCondition{g.All, g.Any} {
			for _, c := range list {
				if _, err := capture(c.ItemID); err != nil {
					return err
				}
				if r.authorize != nil && r.authorize(ctx, actor, c.ItemID, c.Capability, nil) != nil {
					return ErrForbidden
				}
			}
		}
		return nil
	}
	if err := guardAllowed(d.Guard); err != nil {
		return err
	}
	var visit func([]ModeNode) error
	visit = func(nodes []ModeNode) error {
		for _, n := range nodes {
			if n.Enabled != nil && !*n.Enabled {
				continue
			}
			switch n.Type {
			case "action":
				if n.ItemID == nil {
					return ErrModeValidation
				}
				kind, err := capture(*n.ItemID)
				if err != nil {
					return err
				}
				if highRiskType(kind) || n.Capability == "locked" {
					return ErrForbidden
				}
				if r.authorize != nil {
					if n.ValueFrom == "comfort" {
						for _, k := range []string{"on", "mode", "target_temp"} {
							if r.authorize(ctx, actor, *n.ItemID, k, true) != nil {
								return ErrForbidden
							}
						}
					} else if r.authorize(ctx, actor, *n.ItemID, n.Capability, n.Value) != nil {
						return ErrForbidden
					}
				}
			case "choose":
				if err := guardAllowed(n.When); err != nil {
					return err
				}
				if err := visit(n.Then); err != nil {
					return err
				}
				if err := visit(n.Else); err != nil {
					return err
				}
			}
		}
		return nil
	}
	return visit(d.Steps)
}

func (r *ModeRunner) Start(ctx context.Context, modeID, actor uuid.UUID, source string) (RunDetail, error) {
	return r.StartWithRequest(ctx, modeID, actor, source, StartRequest{})
}

type StartRequest struct {
	RequestID         uuid.UUID
	ConfirmHousehold  bool
	ExpectedUpdatedAt *time.Time
}

// StartWithRequest serializes admission on the mode row, not on a process
// lock. The receipt, the run and all initial steps commit as a single unit.
func (r *ModeRunner) StartWithRequest(ctx context.Context, modeID, actor uuid.UUID, source string, request StartRequest) (RunDetail, error) {
	requestID := request.RequestID
	if source == "" {
		source = "manual"
	}
	if store.Restricted(ctx) || actor == uuid.Nil {
		return RunDetail{}, ErrForbidden
	}
	mode, err := r.GetMode(ctx, modeID)
	if err != nil {
		return RunDetail{}, err
	}
	if !mode.Enabled {
		return RunDetail{}, ErrModeDisabled
	}
	if request.ExpectedUpdatedAt != nil && !request.ExpectedUpdatedAt.Equal(mode.UpdatedAt.Time) {
		return RunDetail{}, ErrRunConflict
	}
	if (strings.Contains(mode.Name, "离家") || modeID.String() == "00000000-0000-4000-8000-000000000502") && (!request.ConfirmHousehold || source != "manual") {
		return RunDetail{}, ErrHouseholdConfirmation
	}
	if mode.RunMode != "restart" && mode.RunMode != "single" {
		return RunDetail{}, ErrRunModeUnsupported
	}
	var d ModeDefinition
	if err = json.Unmarshal(mode.Definition, &d); err != nil {
		return RunDetail{}, ErrModeValidation
	}
	versions := make(map[string]string)
	if err = r.checkTargets(ctx, actor, d, versions); err != nil {
		return RunDetail{}, err
	}
	ok, reason, _ := r.evaluateGuard(ctx, d.Guard, actor, versions)
	hh := store.HouseholdFrom(ctx)
	tx, err := r.pool.Begin(ctx)
	if err != nil {
		return RunDetail{}, err
	}
	defer tx.Rollback(ctx)
	var current bool
	if err := tx.QueryRow(ctx, `SELECT enabled AND updated_at=$3 FROM mode WHERE household_id=$1 AND id=$2 FOR UPDATE`, hh, modeID, mode.UpdatedAt).Scan(&current); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return RunDetail{}, ErrModeNotFound
		}
		return RunDetail{}, err
	}
	if !current {
		return RunDetail{}, ErrRunConflict
	}
	var req pgtype.UUID
	if requestID != uuid.Nil {
		req = pgUUID(requestID)
		var existing uuid.UUID
		var same bool
		err = tx.QueryRow(ctx, `SELECT id,coalesce(mode_id=$4 AND source=$5,false) FROM run
    WHERE household_id=$1 AND triggered_by=$2 AND request_id=$3`, hh, actor, req, modeID, source).Scan(&existing, &same)
		if err == nil {
			if !same {
				return RunDetail{}, ErrRunConflict
			}
			if err = tx.Commit(ctx); err != nil {
				return RunDetail{}, err
			}
			return r.GetRun(ctx, existing)
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return RunDetail{}, err
		}
	}
	var previous []uuid.UUID
	if ok {
		// A stale single run never blocks a replacement beyond its deadline.
		rows, err := tx.Query(ctx, `SELECT id,coalesce(deadline_at,started_at+interval '5 minutes')>clock_timestamp()
   FROM run WHERE household_id=$1 AND mode_id=$2 AND status='running' FOR UPDATE`, hh, modeID)
		if err != nil {
			return RunDetail{}, err
		}
		var live bool
		for rows.Next() {
			var id uuid.UUID
			var active bool
			if err = rows.Scan(&id, &active); err != nil {
				rows.Close()
				return RunDetail{}, err
			}
			previous = append(previous, id)
			live = live || active
		}
		rows.Close()
		if err = rows.Err(); err != nil {
			return RunDetail{}, err
		}
		if live && mode.RunMode == "single" {
			return RunDetail{}, ErrModeAlreadyRunning
		}
		for _, id := range previous {
			if err = stopRun(ctx, tx, id, RunStatusCancelled, "旧场景已停止，已发指令请核对设备"); err != nil {
				return RunDetail{}, err
			}
		}
	}
	runID := uuid.New()
	status := RunStatusRunning
	if !ok {
		status = RunStatusCancelled
	}
	var row storegen.Run
	err = tx.QueryRow(ctx, `INSERT INTO run(id,household_id,mode_id,status,definition_snapshot,triggered_by,source,request_id,started_at,deadline_at,finished_at)
 VALUES($1,$2,$3,$4,$5::jsonb || jsonb_build_object('_controlTargets',$10::jsonb),$6,$7,$8,clock_timestamp(),clock_timestamp()+$9*interval '1 millisecond',
 CASE WHEN $4='cancelled' THEN clock_timestamp() ELSE NULL END)
 RETURNING id,mode_id,status,definition_snapshot,triggered_by,source,started_at,finished_at`,
		runID, hh, modeID, status, mode.Definition, actor, source, req, max(int64(1), r.maxRunDuration.Milliseconds()), versions).Scan(
		&row.ID, &row.ModeID, &row.Status, &row.DefinitionSnapshot, &row.TriggeredBy, &row.Source, &row.StartedAt, &row.FinishedAt)
	if isUniqueViolation(err) {
		return RunDetail{}, ErrRunConflict
	}
	if err != nil {
		return RunDetail{}, err
	}
	result := RunDetail{Run: row}
	q := storegen.New(tx)
	var rejected RunStepMessage
	if !ok {
		result.Reason = reason
		now := time.Now()
		rejected = RunStepMessage{HouseholdID: hh, RunID: runID, NodeID: GuardNodeID, Path: "000", Alias: "守卫条件检查", Status: StepStatusSkipped, Error: reason, RunStatus: status, StartedAt: &now, FinishedAt: &now}
		st, err := q.UpsertRunStep(ctx, stepParams(rejected))
		if err != nil {
			return RunDetail{}, err
		}
		result.Steps = []storegen.RunStep{st}
	} else {
		for i, n := range d.Steps {
			st, err := q.UpsertRunStep(ctx, storegen.UpsertRunStepParams{RunID: row.ID, NodeID: n.NodeID, Path: fmt.Sprintf("%03d", i), Alias: pgText(n.Alias), Status: StepStatusPending})
			if err != nil {
				return RunDetail{}, err
			}
			result.Steps = append(result.Steps, st)
		}
	}
	if err = tx.Commit(ctx); err != nil {
		return RunDetail{}, err
	}
	for _, id := range previous {
		r.interrupt(id)
	}
	if !ok {
		if r.broadcaster != nil {
			r.broadcaster.BroadcastRunStep(rejected)
		}
		return result, nil
	}
	runCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), r.maxRunDuration)
	r.mu.Lock()
	r.active[runID] = cancel
	r.mu.Unlock()
	go func() {
		defer func() {
			cancel()
			r.mu.Lock()
			delete(r.active, runID)
			r.mu.Unlock()
		}()
		if err := r.Advance(runCtx, runID); err != nil && !errors.Is(err, errRunEnded) {
			// Failed progress (e.g. a dropped DB response) must never be retried
			// blindly. Stop outstanding steps and retain completed ones for review.
			cleanup, done := context.WithTimeout(context.WithoutCancel(runCtx), finishTimeout)
			defer done()
			_ = r.endOutstanding(cleanup, runID, RunStatusFailed, "执行中断，未完成的步骤需重新确认")
		}
	}()
	return result, nil
}

func (r *ModeRunner) interrupt(id uuid.UUID) {
	r.mu.Lock()
	cancel := r.active[id]
	r.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// stopRun requires the caller to own the household-scoped run row lock.
func stopRun(ctx context.Context, tx pgx.Tx, id uuid.UUID, status, reason string) error {
	if _, err := tx.Exec(ctx, `UPDATE run SET status=$2,finished_at=clock_timestamp() WHERE id=$1 AND status='running'`, id, status); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, `UPDATE run_step SET status='skipped',error=$2,finished_at=clock_timestamp()
   WHERE run_id=$1 AND status IN ('running','pending')`, id, reason)
	return err
}

func (r *ModeRunner) endOutstanding(ctx context.Context, id uuid.UUID, status, reason string) error {
	tx, err := r.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var active bool
	err = tx.QueryRow(ctx, "SELECT status='running' FROM run WHERE id=$1 AND household_id=$2 FOR UPDATE", id, store.HouseholdFrom(ctx)).Scan(&active)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrRunNotFound
	}
	if err != nil {
		return err
	}
	if active {
		if err = stopRun(ctx, tx, id, status, reason); err != nil {
			return err
		}
	}
	if err = tx.Commit(ctx); err != nil {
		return err
	}
	if active {
		r.interrupt(id)
	}
	return nil
}

// A foreign ID must not touch even the local cancellation handle.
func (r *ModeRunner) Cancel(ctx context.Context, id uuid.UUID) (RunDetail, error) {
	if store.Restricted(ctx) {
		return RunDetail{}, ErrForbidden
	}
	if err := r.endOutstanding(ctx, id, RunStatusCancelled, "已取消，已发指令请核对设备"); err != nil {
		return RunDetail{}, err
	}
	result, err := r.GetRun(ctx, id)
	if err == nil && r.broadcaster != nil {
		for _, st := range result.Steps {
			if st.Status == StepStatusSkipped {
				r.broadcaster.BroadcastRunStep(RunStepMessage{HouseholdID: store.HouseholdFrom(ctx), RunID: id, NodeID: st.NodeID, Path: st.Path, Alias: st.Alias.String, Status: st.Status, Error: st.Error.String, RunStatus: result.Run.Status, FinishedAt: &st.FinishedAt.Time})
			}
		}
	}
	return result, err
}

func (r *ModeRunner) DeleteMode(ctx context.Context, id uuid.UUID) error {
	if store.Restricted(ctx) {
		return ErrForbidden
	}
	tx, err := r.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	hh := store.HouseholdFrom(ctx)
	var mid uuid.UUID
	if err = tx.QueryRow(ctx, "SELECT id FROM mode WHERE id=$1 AND household_id=$2 FOR UPDATE", id, hh).Scan(&mid); errors.Is(err, pgx.ErrNoRows) {
		return ErrModeNotFound
	}
	if err != nil {
		return err
	}

	ids, err := stopModeRuns(ctx, tx, id, "场景已删除")
	if err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, "DELETE FROM mode WHERE id=$1 AND household_id=$2", id, hh); err != nil {
		return err
	}
	if err = tx.Commit(ctx); err != nil {
		return err
	}
	for _, runID := range ids {
		r.interrupt(runID)
	}
	return nil
}

// The caller holds the mode row lock until changes to the mode and to each
// affected run become visible together.
func stopModeRuns(ctx context.Context, tx pgx.Tx, id uuid.UUID, reason string) ([]uuid.UUID, error) {
	hh := store.HouseholdFrom(ctx)
	rows, err := tx.Query(ctx, "SELECT id FROM run WHERE mode_id=$1 AND household_id=$2 AND status='running' FOR UPDATE", id, hh)
	if err != nil {
		return nil, err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return nil, err
	}
	for _, runID := range ids {
		if err := stopRun(ctx, tx, runID, RunStatusCancelled, reason); err != nil {
			return nil, err
		}
	}

	return ids, nil
}
