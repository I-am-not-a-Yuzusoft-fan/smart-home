package control_test

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
	"github.com/google/uuid"
)

type countingAdapter struct{ sends atomic.Int32 }

func (a *countingAdapter) Dispatch(_ context.Context, c device.Command) (any, error) {
	a.sends.Add(1)
	return c.Value, nil
}

func TestDispatchReauthorizesAfterFinalCallback(t *testing.T) {
	pool := openTestPool(t)
	a := addHome(t, pool)
	driver := &countingAdapter{}
	h := control.NewCommandHandler(pool, driver, time.Second)
	var revoked atomic.Bool
	h.SetAuthorizer(func(context.Context, uuid.UUID, uuid.UUID, string, any) error {
		if revoked.Load() {
			return errors.New("authorization ended")
		}
		return nil
	})
	cmd := a.light(true)
	cmd.BeforeDispatch = func(context.Context) error { revoked.Store(true); return nil }
	_, err := h.Handle(a.ctx, cmd)
	if driver.sends.Load() != 0 {
		t.Fatalf("driver was called after access ended: %d", driver.sends.Load())
	}
	wantCode(t, err, "FORBIDDEN")
	revoked.Store(false)
	cmd.BeforeDispatch = nil
	_, err = h.Handle(a.ctx, cmd)
	wantCode(t, err, "FORBIDDEN")
	if _, err = h.Handle(a.ctx, a.light(false)); err != nil {
		t.Fatalf("rejection did not free the device: %v", err)
	}
}

func TestChangedDeviceOrExpiredLeaseStopsDispatch(t *testing.T) {
	pool := openTestPool(t)
	a := addHome(t, pool)
	driver := &countingAdapter{}
	h := control.NewCommandHandler(pool, driver, time.Second)
	for _, update := range []string{
		`UPDATE item SET room_hash='55a63f4ca5fd6291',updated_at=clock_timestamp() WHERE id=$1`,
		`UPDATE item SET attrs=jsonb_build_object('binding',jsonb_build_object('deviceId','other')) WHERE id=$1`,
		`UPDATE control_device SET lease_until=clock_timestamp()-interval '1 second' WHERE item_id=$1`,
	} {
		cmd := a.light(true)
		cmd.BeforeDispatch = func(ctx context.Context) error {
			_, err := pool.Exec(ctx, update, a.lamp)
			return err
		}
		_, err := h.Handle(a.ctx, cmd)
		if driver.sends.Load() != 0 {
			t.Fatalf("driver was called after target change or lease loss: %d", driver.sends.Load())
		}
		wantCode(t, err, "CONFLICT")
	}
	if _, err := h.Handle(a.ctx, a.light(false)); err != nil {
		t.Fatal(err)
	}
}

type interceptCommand struct {
	control.CommandHandler
	intercept func(context.Context) error
}

func (w interceptCommand) Handle(ctx context.Context, c control.Command) (control.CommandResult, error) {
	original := c.BeforeDispatch
	c.BeforeDispatch = func(ctx context.Context) error {
		if original != nil {
			if err := original(ctx); err != nil {
				return err
			}
		}
		return w.intercept(ctx)
	}
	return w.CommandHandler.Handle(ctx, c)
}

func TestCrossProcessCancellationStopsReservedSceneCommand(t *testing.T) {
	pool := openTestPool(t)
	a := addHome(t, pool)
	driver := &countingAdapter{}
	h := control.NewCommandHandler(pool, driver, 3*time.Second)
	entered := make(chan struct{})
	released := make(chan struct{})
	gated := interceptCommand{CommandHandler: h, intercept: func(ctx context.Context) error {
		close(entered)
		select {
		case <-released:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}}
	left, right := control.NewModeRunner(pool, gated, nil), control.NewModeRunner(pool, h, nil)
	id := createScene(t, left, a, control.ModeNode{NodeID: "a", Type: "action", ItemID: &a.lamp, Capability: "on", Value: true})
	run, err := left.Start(a.ctx, id, a.admin, "manual")
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("command did not enter authorization gate")
	}
	_, err = right.Cancel(a.ctx, uuid.UUID(run.Run.ID.Bytes))
	close(released)
	if err != nil {
		t.Fatal(err)
	}
	for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); {
		status, err := h.Safety(a.ctx, a.admin, a.lamp)
		if err != nil {
			t.Fatal(err)
		}
		if !status.InProgress {
			if driver.sends.Load() != 0 || status.LastResult != "rejected" {
				t.Fatalf("cancellation lost after reservation: calls=%d, result=%s", driver.sends.Load(), status.LastResult)
			}
			return
		}
		time.Sleep(time.Millisecond * 10)
	}
	t.Fatal("reservation was not resolved")
}

func TestDelayedSceneBindsOriginalRoomAndIntegration(t *testing.T) {
	pool := openTestPool(t)
	a := addHome(t, pool)
	driver := &countingAdapter{}
	h := control.NewCommandHandler(pool, driver, time.Second)
	runner := control.NewModeRunner(pool, h, nil)
	mode := createScene(t, runner, a, control.ModeNode{NodeID: "wait", Type: "delay", Ms: 350}, control.ModeNode{NodeID: "after", Type: "action", ItemID: &a.lamp, Capability: "on", Value: true})
	for _, update := range []string{
		`UPDATE item SET room_hash='55a63f4ca5fd6291',updated_at=clock_timestamp() WHERE id=$1`,
		`UPDATE item SET attrs=jsonb_build_object('binding',jsonb_build_object('deviceId','new')) WHERE id=$1`,
	} {
		run, err := runner.Start(a.ctx, mode, a.admin, "manual")
		if err != nil {
			t.Fatal(err)
		}
		if _, err = pool.Exec(a.ctx, update, a.lamp); err != nil {
			t.Fatal(err)
		}
		final := awaitScene(t, runner, a.ctx, uuid.UUID(run.Run.ID.Bytes))
		if driver.sends.Load() != 0 || final.Steps[1].Status != "skipped" {
			t.Fatalf("delayed scene used a changed target: sends=%d, status=%s", driver.sends.Load(), final.Steps[1].Status)
		}
	}
}

// Block the actual INSERT ... ON CONFLICT for the device, then commit a
// change between the command's initial authorization and its adapter call.
// Synchronize on Postgres's reported blocker, not an assumed sleep duration.
func TestSceneRechecksAfterAdmissionWait(t *testing.T) {
	pool := openTestPool(t)
	for _, change := range []string{"cancel", "binding", "room", "branch", "guard-device"} {
		t.Run(change, func(t *testing.T) {
			a := addHome(t, pool)
			conditionID := uuid.New()
			a.addDevice(t, pool, conditionID, "ceiling_light")
			setStateForTest(t, pool, conditionID, "on", true)
			driver := &countingAdapter{}
			h := control.NewCommandHandler(pool, driver, time.Second)
			left, right := control.NewModeRunner(pool, h, nil), control.NewModeRunner(pool, h, nil)
			mode := createScene(t, left, a, control.ModeNode{
				NodeID: "choice", Type: "choose",
				When: &control.ModeGuard{All: []control.ModeCondition{{ItemID: conditionID, Capability: "on", Op: "==", Value: true}}},
				Then: []control.ModeNode{{NodeID: "a", Type: "action", ItemID: &a.lamp, Capability: "on", Value: true}},
			})
			ctx, cancel := context.WithTimeout(a.ctx, 6*time.Second)
			defer cancel()
			tx, err := pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer tx.Rollback(a.ctx)
			if _, err := tx.Exec(ctx, "INSERT INTO control_device(item_id) VALUES($1)", a.lamp); err != nil {
				t.Fatal(err)
			}
			run, err := left.Start(ctx, mode, a.admin, "manual")
			if err != nil {
				t.Fatal(err)
			}
			runID := uuid.UUID(run.Run.ID.Bytes)
			for {
				var waiting bool
				err = pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
					AND $1::integer=ANY(pg_blocking_pids(pid)))`, int32(tx.Conn().PgConn().PID())).Scan(&waiting)
				if err != nil {
					t.Fatalf("command did not reach the device row: %v", err)
				}
				if waiting {
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
			switch change {
			case "cancel":
				// A second process must be able to cancel before we release the
				// device. Taking a run lock while waiting on that device deadlocks.
				stopCtx, stop := context.WithTimeout(ctx, 2*time.Second)
				_, err = right.Cancel(stopCtx, runID)
				stop()
			case "binding":
				_, err = tx.Exec(ctx, `UPDATE item SET attrs='{"binding":{"deviceId":"new"}}' WHERE id=$1`, a.lamp)
			case "room":
				_, err = tx.Exec(ctx, "UPDATE item SET room_hash='55a63f4ca5fd6291',updated_at=clock_timestamp() WHERE id=$1", a.lamp)
			case "branch":
				_, err = tx.Exec(ctx, "UPDATE capability_state SET value='false',updated_at=clock_timestamp() WHERE item_id=$1", conditionID)
			case "guard-device":
				_, err = tx.Exec(ctx, "UPDATE item SET room_hash='55a63f4ca5fd6291' WHERE id=$1", conditionID)
			}
			if err != nil {
				t.Fatal(err)
			}
			if err := tx.Commit(ctx); err != nil {
				t.Fatal(err)
			}
			for {
				var done bool
				err = pool.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM command_log WHERE run_id=$1 AND completed_at IS NOT NULL)", runID).Scan(&done)
				if err != nil {
					t.Fatalf("receipt did not close: %v", err)
				}
				if done {
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
			final := awaitScene(t, left, a.ctx, runID)
			if driver.sends.Load() != 0 || len(final.Steps) != 2 || final.Steps[1].Status != control.StepStatusSkipped {
				t.Fatalf("the queued action was not skipped: sends=%d, status=%s", driver.sends.Load(), final.Run.Status)
			}
			if change == "cancel" && final.Run.Status != control.RunStatusCancelled {
				t.Fatalf("cancelled run revived: %s", final.Run.Status)
			}
		})
	}
}

func TestLegacySceneCannotDispatchWithoutTargetVersion(t *testing.T) {
	pool := openTestPool(t)
	a := addHome(t, pool)
	driver := &countingAdapter{}
	r := control.NewModeRunner(pool, control.NewCommandHandler(pool, driver, time.Second), nil)
	mode := createScene(t, r, a, control.ModeNode{NodeID: "a", Type: "action", ItemID: &a.lamp, Capability: "on", Value: true})
	runID := uuid.New()
	if _, err := pool.Exec(a.ctx, `INSERT INTO run(id,household_id,mode_id,status,definition_snapshot,triggered_by,source,started_at)
 SELECT $1,household_id,id,'running',definition,$2,'manual',clock_timestamp() FROM mode WHERE id=$3`, runID, a.admin, mode); err != nil {
		t.Fatal(err)
	}
	if err := r.Advance(a.ctx, runID); err != nil {
		t.Fatal(err)
	}
	final := awaitScene(t, r, a.ctx, runID)
	if driver.sends.Load() != 0 || final.Run.Status != control.RunStatusFailed {
		t.Fatalf("unverifiable scene reached the adapter: sends=%d, status=%s", driver.sends.Load(), final.Run.Status)
	}
}
