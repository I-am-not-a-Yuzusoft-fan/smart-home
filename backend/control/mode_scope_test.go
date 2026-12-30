package control_test

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

func createScene(t *testing.T, r *control.ModeRunner, h testHome, steps ...control.ModeNode) uuid.UUID {
	t.Helper()
	raw, err := json.Marshal(control.ModeDefinition{Version: 1, Steps: steps})
	if err != nil {
		t.Fatal(err)
	}
	m, err := r.CreateMode(h.ctx, control.ModeWriteInput{Name: uuid.NewString(), Definition: raw, RunMode: "single", Enabled: true, CreatedBy: h.admin})
	if err != nil {
		t.Fatal(err)
	}
	return uuid.UUID(m.ID.Bytes)
}

func awaitScene(t *testing.T, r *control.ModeRunner, ctx context.Context, id uuid.UUID) control.RunDetail {
	t.Helper()
	for end := time.Now().Add(4 * time.Second); time.Now().Before(end); {
		d, err := r.GetRun(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		if d.Run.Status != control.RunStatusRunning {
			return d
		}
		time.Sleep(time.Millisecond * 10)
	}
	t.Fatal("scene did not terminate")
	return control.RunDetail{}
}

func TestModeCannotReferToOtherHomes(t *testing.T) {
	pool := openTestPool(t)
	a, b := addHome(t, pool), addHome(t, pool)
	r := control.NewModeRunner(pool, control.NewCommandHandler(pool, device.NewSimulatorAdapter(0, 0), time.Second), nil)
	for _, d := range []control.ModeDefinition{
		{Version: 1, Steps: []control.ModeNode{{NodeID: "f", Type: "action", ItemID: &b.lamp, Capability: "on", Value: true}}},
		{Version: 1, Guard: &control.ModeGuard{All: []control.ModeCondition{{ItemID: b.lamp, Capability: "on", Op: "==", Value: true}}}, Steps: []control.ModeNode{{NodeID: "d", Type: "delay", Ms: 1}}},
	} {
		raw, _ := json.Marshal(d)
		_, err := r.CreateMode(a.ctx, control.ModeWriteInput{Name: uuid.NewString(), Definition: raw, Enabled: true, CreatedBy: a.admin})
		if !errors.Is(err, control.ErrModeValidation) {
			t.Errorf("foreign reference should be rejected, got %v", err)
		}
	}
}

func TestForeignCancelDoesNotChangeActiveScene(t *testing.T) {
	pool := openTestPool(t)
	a, b := addHome(t, pool), addHome(t, pool)
	r := control.NewModeRunner(pool, control.NewCommandHandler(pool, device.NewSimulatorAdapter(0, 0), time.Second), nil)
	modeID := createScene(t, r, a, control.ModeNode{NodeID: "d", Type: "delay", Ms: 350}, control.ModeNode{NodeID: "a", Type: "action", ItemID: &a.lamp, Capability: "on", Value: true})
	started, err := r.Start(a.ctx, modeID, a.admin, "manual")
	if err != nil {
		t.Fatal(err)
	}
	id := uuid.UUID(started.Run.ID.Bytes)
	if _, err = r.Cancel(b.ctx, id); !errors.Is(err, control.ErrRunNotFound) {
		t.Fatalf("foreign cancel: %v", err)
	}
	final := awaitScene(t, r, a.ctx, id)
	if final.Run.Status != "ok" || final.Steps[1].Status != "ok" {
		t.Fatalf("foreign cancel stopped the owner's run: %+v", final)
	}
}

func insertTempModeForHousehold(t *testing.T, pool *pgxpool.Pool, a testHome, d control.ModeDefinition) uuid.UUID {
	t.Helper()
	raw, err := json.Marshal(d)
	if err != nil {
		t.Fatal(err)
	}
	mode := uuid.New()
	if _, err = pool.Exec(a.ctx, "INSERT INTO mode(id,household_id,name,definition,created_by) VALUES($1,$2,$3,$4,$5)", mode, a.id, uuid.NewString(), raw, a.admin); err != nil {
		t.Fatal(err)
	}
	return mode
}

// Stop just after the first step commits. The executor holds no connection
// or row lock here, so other services can replay and cancel the run normally.
type sceneStepBarrier struct {
	reached chan uuid.UUID
	release chan struct{}
}

func (b *sceneStepBarrier) BroadcastRunStep(msg control.RunStepMessage) {
	if msg.NodeID == "wait" && msg.Status == control.StepStatusRunning {
		b.reached <- msg.RunID
		<-b.release
	}
}

func TestSceneReplayAndCancellationAcrossRevisions(t *testing.T) {
	pool := openTestPool(t)
	a := addHome(t, pool)
	cmd := control.NewCommandHandler(pool, device.NewSimulatorAdapter(0, 0), time.Second)
	barrier := &sceneStepBarrier{reached: make(chan uuid.UUID, 12), release: make(chan struct{})}
	release := sync.OnceFunc(func() { close(barrier.release) })
	defer release()
	left, right := control.NewModeRunner(pool, cmd, barrier), control.NewModeRunner(pool, cmd, barrier)
	mode := createScene(t, left, a, control.ModeNode{NodeID: "wait", Type: "delay", Ms: 50}, control.ModeNode{NodeID: "after", Type: "action", ItemID: &a.lamp, Capability: "on", Value: true})
	req := control.StartRequest{RequestID: uuid.New()}
	type result struct {
		run control.RunDetail
		err error
	}
	results := make(chan result, 12)
	for i := 0; i < cap(results); i++ {
		worker := []*control.ModeRunner{left, right}[i%2]
		go func() {
			run, err := worker.StartWithRequest(a.ctx, mode, a.admin, "manual", req)
			results <- result{run, err}
		}()
	}
	var id uuid.UUID
	for i := 0; i < cap(results); i++ {
		result := <-results
		if result.err != nil {
			t.Fatal(result.err)
		}
		if id == uuid.Nil {
			id = uuid.UUID(result.run.Run.ID.Bytes)
		}
		if id != uuid.UUID(result.run.Run.ID.Bytes) {
			t.Fatalf("another run created for same idempotency key")
		}
	}
	select {
	case running := <-barrier.reached:
		if running != id {
			t.Fatal("different run reached the delay")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("executor did not start")
	}
	resultAtCancel, err := control.NewModeRunner(pool, cmd, nil).Cancel(a.ctx, id)
	if err != nil || resultAtCancel.Run.Status != control.RunStatusCancelled {
		t.Fatalf("cancel during in-flight step: %s, %v", resultAtCancel.Run.Status, err)
	}
	release()
	deadline := time.Now().Add(10 * time.Second)
	for left.ExecutingForTest(id) || right.ExecutingForTest(id) {
		if time.Now().After(deadline) {
			t.Fatal("cancelled executor did not exit")
		}
		time.Sleep(5 * time.Millisecond)
	}
	cancelled := awaitScene(t, left, a.ctx, id)
	if cancelled.Run.Status != control.RunStatusCancelled || len(cancelled.Steps) != 2 ||
		cancelled.Steps[0].Status != control.StepStatusSkipped || cancelled.Steps[1].Status != control.StepStatusSkipped {
		t.Fatalf("cancel overwritten by another revision: %+v", cancelled)
	}
	if logs, err := cmd.ListLogs(a.ctx, 10); err != nil || len(logs) > 0 {
		t.Fatalf("cancelled commands reached driver: %+v %v", logs, err)
	}
}

func TestSceneLateCancellationAcrossRevisionsPreservesCompletedAction(t *testing.T) {
	pool := openTestPool(t)
	a := addHome(t, pool)
	cmd := control.NewCommandHandler(pool, device.NewSimulatorAdapter(0, 0), time.Second)
	owner := control.NewModeRunner(pool, cmd, nil)
	mode := createScene(t, owner, a, control.ModeNode{NodeID: "done", Type: "action", ItemID: &a.lamp, Capability: "on", Value: true})
	run, err := owner.Start(a.ctx, mode, a.admin, "manual")
	if err != nil {
		t.Fatal(err)
	}
	id := uuid.UUID(run.Run.ID.Bytes)
	if final := awaitScene(t, owner, a.ctx, id); final.Run.Status != control.RunStatusOK {
		t.Fatalf("scene did not complete: %+v", final)
	}
	late, err := control.NewModeRunner(pool, cmd, nil).Cancel(a.ctx, id)
	if err != nil || late.Run.Status != control.RunStatusOK || len(late.Steps) != 1 || late.Steps[0].Status != control.StepStatusOK {
		t.Fatalf("late cancellation rewrote the actual outcome: %+v, %v", late, err)
	}
	if logs, err := cmd.ListLogs(a.ctx, 10); err != nil || len(logs) != 1 {
		t.Fatalf("completed action should have just one receipt, got %d, %v", len(logs), err)
	}
}

func TestDelayedStepRechecksLivePermissionAndNewerIntent(t *testing.T) {
	pool := openTestPool(t)
	a := addHome(t, pool)
	cmd := control.NewCommandHandler(pool, device.NewSimulatorAdapter(0, 0), time.Second)
	r := control.NewModeRunner(pool, cmd, nil)
	var revoked atomic.Bool
	authorize := func(ctx context.Context, actor, item uuid.UUID, key string, value any) error {
		if revoked.Load() {
			return control.ErrForbidden
		}
		if actor != a.admin || item != a.lamp || key != "on" {
			return errors.New("unexpected authorization request")
		}
		return nil
	}
	cmd.SetAuthorizer(authorize)
	r.SetAuthorizer(authorize)
	mode := createScene(t, r, a, control.ModeNode{NodeID: "wait", Type: "delay", Ms: 155}, control.ModeNode{NodeID: "off", Type: "action", ItemID: &a.lamp, Capability: "on", Value: false})
	run, err := r.Start(a.ctx, mode, a.admin, "manual")
	if err != nil {
		t.Fatal(err)
	}
	revoked.Store(true)
	final := awaitScene(t, r, a.ctx, uuid.UUID(run.Run.ID.Bytes))
	if final.Run.Status != "failed" {
		t.Fatalf("revoked execution succeeded: %+v", final)
	}
	revoked.Store(false)
	run, err = r.Start(a.ctx, mode, a.admin, "manual")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := cmd.Handle(a.ctx, a.light(true)); err != nil {
		t.Fatal(err)
	}
	final = awaitScene(t, r, a.ctx, uuid.UUID(run.Run.ID.Bytes))
	if len(final.Steps) != 2 || final.Steps[1].Status != "skipped" {
		t.Fatalf("newer intent ignored: %+v", final)
	}
	states, err := cmd.ListStates(a.ctx, a.lamp)
	if err != nil || len(states) != 1 || string(states[0].Value) != "true" {
		t.Fatalf("stale command overwrote recent manual action: %+v, %v", states, err)
	}
}

func TestStaleOccupancyNeverChoosesElseAndRoomFallbackIsForbidden(t *testing.T) {
	pool := openTestPool(t)
	a, b := addHome(t, pool), addHome(t, pool)
	pir, ac, sensor, other := uuid.New(), uuid.New(), uuid.New(), uuid.New()
	a.addDevice(t, pool, pir, "sensor_pir")
	a.addDevice(t, pool, ac, "ac")
	a.addDevice(t, pool, sensor, "sensor_th")
	b.addDevice(t, pool, other, "sensor_th")
	setStateForTest(t, pool, pir, "occupied", false)
	if _, err := pool.Exec(a.ctx, "UPDATE capability_state SET updated_at=now()-interval '2 minutes' WHERE item_id=$1", pir); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(a.ctx, "UPDATE item SET room_hash='55a63f4ca5fd6291' WHERE id=$1", sensor); err != nil {
		t.Fatal(err)
	}
	for _, id := range []uuid.UUID{sensor, other} {
		setStateForTest(t, pool, id, "temperature", 35)
		setStateForTest(t, pool, id, "humidity", 70)
	}
	cmd := control.NewCommandHandler(pool, device.NewSimulatorAdapter(0, 0), time.Second)
	r := control.NewModeRunner(pool, cmd, nil)
	guard := &control.ModeGuard{All: []control.ModeCondition{{ItemID: pir, Capability: "occupied", Op: "==", Value: true}}}
	mode := createScene(t, r, a, control.ModeNode{NodeID: "branch", Type: "choose", When: guard, Else: []control.ModeNode{{NodeID: "wrong", Type: "action", ItemID: &a.lamp, Capability: "on", Value: false}}}, control.ModeNode{NodeID: "comfort", Type: "action", ItemID: &ac, Capability: "target_temp", ValueFrom: "comfort"})
	run, err := r.Start(a.ctx, mode, a.admin, "manual")
	if err != nil {
		t.Fatal(err)
	}
	final := awaitScene(t, r, a.ctx, uuid.UUID(run.Run.ID.Bytes))
	if len(final.Steps) != 2 || !strings.Contains(final.Steps[0].Error.String, "过期") || final.Steps[1].Status != "skipped" {
		t.Fatalf("stale occupancy or neighboring sensor used: %+v", final)
	}
	if logs, err := cmd.ListLogs(a.ctx, 10); err != nil || len(logs) > 0 {
		t.Fatalf("invalid sensor triggered controls: %+v %v", logs, err)
	}
}

func TestUpdatingOrDeletingModeCancelsOutstandingSteps(t *testing.T) {
	pool := openTestPool(t)
	a := addHome(t, pool)
	h := control.NewCommandHandler(pool, device.NewSimulatorAdapter(0, 0), time.Second)
	left, right := control.NewModeRunner(pool, h, nil), control.NewModeRunner(pool, h, nil)
	mode := createScene(t, left, a, control.ModeNode{NodeID: "d", Type: "delay", Ms: 600}, control.ModeNode{NodeID: "a", Type: "action", ItemID: &a.lamp, Capability: "on", Value: true})
	before, err := left.GetMode(a.ctx, mode)
	if err != nil {
		t.Fatal(err)
	}
	started, err := left.Start(a.ctx, mode, a.admin, "manual")
	if err != nil {
		t.Fatal(err)
	}
	updated, err := right.UpdateMode(a.ctx, mode, control.ModeWriteInput{Name: "预览已变更", Definition: before.Definition, RunMode: "single", Enabled: true})
	if err != nil {
		t.Fatal(err)
	}
	if final := awaitScene(t, left, a.ctx, uuid.UUID(started.Run.ID.Bytes)); final.Run.Status != "cancelled" {
		t.Fatal("altered mode was left running")
	}
	if _, err := right.StartWithRequest(a.ctx, mode, a.admin, "manual", control.StartRequest{RequestID: uuid.New(), ExpectedUpdatedAt: &before.UpdatedAt.Time}); !errors.Is(err, control.ErrRunConflict) {
		t.Fatalf("stale launch %v", err)
	}
	second, err := left.StartWithRequest(a.ctx, mode, a.admin, "manual", control.StartRequest{RequestID: uuid.New(), ExpectedUpdatedAt: &updated.UpdatedAt.Time})
	if err != nil {
		t.Fatal(err)
	}
	if err = right.DeleteMode(a.ctx, mode); err != nil {
		t.Fatal(err)
	}
	if final := awaitScene(t, left, a.ctx, uuid.UUID(second.Run.ID.Bytes)); final.Run.Status != "cancelled" {
		t.Fatal("deleted mode was left running")
	}
	time.Sleep(650 * time.Millisecond)
	if logs, err := h.ListLogs(a.ctx, 5); err != nil || len(logs) > 0 {
		t.Fatalf("cancelled mode has side effects: %+v, %v", logs, err)
	}
}

func TestFinalAuthorizationGateFailsClosedWithoutHoldingDBConnection(t *testing.T) {
	base := openTestPool(t)
	cfg := base.Config()
	cfg.MaxConns = 1
	pool, err := pgxpool.NewWithConfig(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	a := addHome(t, pool)
	h := control.NewCommandHandler(pool, device.NewSimulatorAdapter(0, 0), time.Second)
	cmd := a.light(true)
	var called atomic.Int32
	cmd.BeforeDispatch = func(ctx context.Context) error {
		called.Add(1)
		if _, err := pool.Exec(ctx, "SELECT 1"); err != nil {
			t.Error(err)
		}
		return errors.New("agent permission withdrawn")
	}
	for i := 0; i < 2; i++ {
		_, err := h.Handle(a.ctx, cmd)
		wantCode(t, err, "FORBIDDEN")
	}
	if called.Load() != 1 {
		t.Fatal("replay reran authorization gate")
	}
	states, err := h.ListStates(a.ctx, a.lamp)
	if err != nil || len(states) != 0 {
		t.Fatalf("gate did not stop dispatch: %+v %v", states, err)
	}
	if _, err := h.Handle(a.ctx, a.light(true)); err != nil {
		t.Fatalf("failed gate did not release device: %v", err)
	}
}

func TestExpiredProtectionDoesNotReplayEarlierAutomation(t *testing.T) {
	pool := openTestPool(t)
	a := addHome(t, pool)
	h := control.NewCommandHandler(pool, device.NewSimulatorAdapter(0, 0), time.Second)
	r := control.NewModeRunner(pool, h, nil)
	if err := h.UpdateSafety(a.ctx, a.member, a.lamp, control.SafetyChange{CapabilityKey: "on", Minutes: 1}); err != nil {
		t.Fatal(err)
	}
	mode := createScene(t, r, a, control.ModeNode{NodeID: "wait", Type: "delay", Ms: 500}, control.ModeNode{NodeID: "off", Type: "action", ItemID: &a.lamp, Capability: "on", Value: false})
	started, err := r.Start(a.ctx, mode, a.admin, "manual")
	if err != nil {
		t.Fatal(err)
	}
	// Simulate protection expiring between the start and the delayed step.
	if _, err = pool.Exec(a.ctx, `UPDATE control_guard SET hold_until=$2::timestamptz+interval '1 millisecond' WHERE item_id=$1`, a.lamp, started.Run.StartedAt); err != nil {
		t.Fatal(err)
	}
	final := awaitScene(t, r, a.ctx, uuid.UUID(started.Run.ID.Bytes))
	if final.Steps[1].Status != "skipped" || !strings.Contains(final.Steps[1].Error.String, "保护") {
		t.Fatalf("expired protection allowed a retroactive operation: %+v", final)
	}
	states, err := h.ListStates(a.ctx, a.lamp)
	if err != nil || len(states) > 0 {
		t.Fatalf("unexpected stale dispatch: %+v %v", states, err)
	}
	if _, err := h.Handle(a.ctx, a.light(true)); err != nil {
		t.Fatalf("fresh intent must be possible after expiry: %v", err)
	}
}

func TestOrphanedRunFailsClosedAndReleasesSingleMode(t *testing.T) {
	pool := openTestPool(t)
	a := addHome(t, pool)
	h := control.NewCommandHandler(pool, device.NewSimulatorAdapter(0, 0), time.Second)
	r := control.NewModeRunner(pool, h, nil)
	id := createScene(t, r, a, control.ModeNode{NodeID: "off", Type: "action", ItemID: &a.lamp, Capability: "on", Value: false})
	run := uuid.New()
	if _, err := pool.Exec(a.ctx, `INSERT INTO run(id,household_id,mode_id,status,definition_snapshot,triggered_by,source,executor_id,started_at,deadline_at)
 SELECT $1,household_id,id,'running',definition,$3,'manual',$4,now()-interval '10 minutes',now()-interval '5 minutes'
 FROM mode WHERE id=$2`, run, id, a.admin, uuid.New()); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(a.ctx, `INSERT INTO run_step(run_id,node_id,path,status) VALUES($1,'off','000','running')`, run); err != nil {
		t.Fatal(err)
	}
	if err := r.Advance(a.ctx, run); err != nil {
		t.Fatal(err)
	}
	if final := awaitScene(t, r, a.ctx, run); final.Run.Status != "failed" || len(final.Steps) != 1 || final.Steps[0].Status != "skipped" {
		t.Fatalf("orphan cleanup failed %+v", final)
	}
	if logs, err := h.ListLogs(a.ctx, 10); err != nil || len(logs) > 0 {
		t.Fatal("interrupted command was replayed")
	}
	started, err := r.Start(a.ctx, id, a.admin, "manual")
	if err != nil {
		t.Fatal(err)
	}
	if final := awaitScene(t, r, a.ctx, uuid.UUID(started.Run.ID.Bytes)); final.Run.Status != "ok" {
		t.Fatalf("fresh start blocked after orphan cleanup: %+v", final)
	}
}
