package control

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control/controltest"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

// The client can stop waiting for COMMIT before the server makes the lease
// visible. Hold the actual retry locks until cancellation reaches the receipt,
// instead of trying to hit a narrow network timeout by varying sleeps.
func TestAdjustmentCancelledDuringRetryCommit(t *testing.T) {
	pool := controltest.Open(t)
	ctx, stop := context.WithTimeout(store.WithHousehold(t.Context(), store.DefaultHouseholdID), 8*time.Second)
	defer stop()
	h := NewCommandHandler(pool, device.NewSimulatorAdapter(0, 0), time.Second)
	c := Command{ItemID: uuid.MustParse("00000000-0000-4000-8000-000000000311"),
		CreatedBy: uuid.MustParse("00000000-0000-4000-8000-000000000001"),
		RequestID: uuid.New(), Source: "manual", CapabilityKey: "brightness", Value: float64(65)}
	d, err := h.lookupDevice(ctx, c.CreatedBy, c.ItemID, c.CapabilityKey)
	if err != nil {
		t.Fatal(err)
	}
	ticket := dispatchTicket{owner: uuid.New(), adjustment: true, itemUpdatedAt: d.updatedAt}
	err = pool.QueryRow(ctx, `INSERT INTO command_log
		(request_id,household_id,item_id,capability_key,target,status,source,created_by,receipt_deadline)
		VALUES ($1,$2,$3,$4,$5,'timeout',$6,$7,clock_timestamp()+interval '30 seconds')
		RETURNING id,created_at`, c.RequestID, store.HouseholdFrom(ctx), c.ItemID, c.CapabilityKey, c.Value, c.Source, c.CreatedBy).
		Scan(&ticket.receiptID, &ticket.intentAt)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, "INSERT INTO control_device(item_id) VALUES($1)", c.ItemID); err != nil {
		t.Fatal(err)
	}

	// Model retryAdjustment after permit, with COMMIT still unresolved.
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(t.Context())
	if _, err := tx.Exec(ctx, "SELECT id FROM command_log WHERE id=$1 FOR UPDATE", ticket.receiptID); err != nil {
		t.Fatal(err)
	}
	if err := h.permit(ctx, tx, c, d, 30000, &ticket); err != nil {
		t.Fatal(err)
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	done := make(chan error, 1)
	go func() { done <- h.waitForAdjustment(cancelled, c, d, 30000, &ticket) }()
	for {
		var waiting bool
		err := tx.QueryRow(ctx, `SELECT EXISTS (
			SELECT 1 FROM pg_locks held JOIN pg_locks waiter USING(transactionid)
			WHERE held.pid=pg_backend_pid() AND held.granted AND NOT waiter.granted)`).Scan(&waiting)
		if err != nil {
			t.Fatalf("cancellation did not wait for the retry: %v", err)
		}
		if waiting {
			break
		}
		select {
		case err := <-done:
			t.Fatalf("cancellation returned before retry was resolved: %v", err)
		case <-time.After(time.Millisecond):
		}
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	var rejected *CommandError
	if err := <-done; !errors.As(err, &rejected) || rejected.Code != "CONFLICT" {
		t.Fatalf("cancellation: %v", err)
	}
	var replay *CommandError
	if _, err := h.Handle(ctx, c); !errors.As(err, &replay) || *replay != *rejected {
		t.Fatalf("replayed cancellation: %v", err)
	}
	var released, closed, unchanged bool
	err = pool.QueryRow(ctx, `SELECT lease_owner IS NULL AND lease_until IS NULL,
		(SELECT status='rejected' AND completed_at IS NOT NULL AND receipt_deadline IS NULL
		 FROM command_log WHERE request_id=$2),
		NOT EXISTS (SELECT 1 FROM state_history WHERE item_id=$1) AND
		(SELECT value='45'::jsonb FROM capability_state WHERE item_id=$1 AND capability_key='brightness')
		FROM control_device WHERE item_id=$1`, c.ItemID, c.RequestID).Scan(&released, &closed, &unchanged)
	if err != nil || !released || !closed || !unchanged {
		t.Fatalf("released=%t closed=%t unchanged=%t err=%v", released, closed, unchanged, err)
	}
	c.RequestID = uuid.New()
	if _, err := h.Handle(ctx, c); err != nil {
		t.Fatalf("a new adjustment could not claim the device: %v", err)
	}
}
