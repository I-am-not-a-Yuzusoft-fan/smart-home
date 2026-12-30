package control_test

import (
	"context"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
)

func dim(a testHome, level float64) control.Command {
	return control.Command{ItemID: a.lamp, CreatedBy: a.admin, RequestID: uuid.New(),
		CapabilityKey: "brightness", Value: level}
}

type adjustmentTest struct {
	pool          *pgxpool.Pool
	home          testHome
	driver        *blockedAdapter
	first, second *control.Handler
	release       func()
	wg            sync.WaitGroup
}

func newAdjustmentTest(t *testing.T) *adjustmentTest {
	t.Helper()
	pool := openTestPool(t)
	a := addHome(t, pool)
	cfg := pool.Config()
	cfg.MaxConns = 1
	single, err := pgxpool.NewWithConfig(a.ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	driver := &blockedAdapter{entered: make(chan device.Command, 8), release: make(chan struct{})}
	q := &adjustmentTest{pool: single, home: a, driver: driver,
		first:   control.NewCommandHandler(pool, driver, 3*time.Second),
		second:  control.NewCommandHandler(single, driver, 3*time.Second),
		release: sync.OnceFunc(func() { close(driver.release) })}
	t.Cleanup(func() { q.release(); q.wg.Wait(); single.Close() })
	return q
}

func (q *adjustmentTest) start(ctx context.Context, h *control.Handler, c control.Command) <-chan error {
	done := make(chan error, 1)
	q.wg.Add(1)
	go func() {
		defer q.wg.Done()
		r, err := h.Handle(ctx, c)
		if err == nil && (r.RequestID != c.RequestID || r.Value != c.Value) {
			err = errors.New("wrong adjustment receipt")
		}
		done <- err
	}()
	return done
}

// Detect an immediate busy rejection by observing the committed receipt.
func (q *adjustmentTest) waitPending(t *testing.T, c control.Command) {
	t.Helper()
	ctx, cancel := context.WithTimeout(q.home.ctx, time.Second)
	defer cancel()
	for {
		var result string
		err := q.pool.QueryRow(ctx, `SELECT coalesce((SELECT
            CASE WHEN completed_at IS NULL THEN 'pending' ELSE coalesce(error,status) END
            FROM command_log WHERE request_id=$1),'')`, c.RequestID).Scan(&result)
		if err != nil {
			t.Fatal(err)
		}
		if result == "pending" {
			return
		}
		if result != "" {
			t.Fatalf("short competing write did not wait: %s", result)
		}
		time.Sleep(time.Millisecond)
	}
}

// Hold the test clients immediately after Postgres commits each pending
// receipt, before their 200 ms budgets start. Waiting for the first device
// and opening separate worker connections must not consume those budgets.
type receiptBarrier chan struct{}

func (b receiptBarrier) TraceQueryStart(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryStartData) context.Context {
	return ctx
}

func (b receiptBarrier) TraceQueryEnd(ctx context.Context, _ *pgx.Conn, result pgx.TraceQueryEndData) {
	if result.CommandTag.String() == "COMMIT" {
		select {
		case <-b:
		case <-ctx.Done():
		}
	}
}

func TestAdjustmentWaitsAcrossWorkersInOrder(t *testing.T) {
	q := newAdjustmentTest(t)
	a := q.home
	barrier := make(receiptBarrier)
	resume := sync.OnceFunc(func() { close(barrier) })
	defer func() { q.release(); resume(); q.wg.Wait() }()
	newWorker := func() *control.Handler {
		cfg := q.pool.Config()
		cfg.ConnConfig.Tracer = barrier
		pool, err := pgxpool.NewWithConfig(a.ctx, cfg)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(pool.Close)
		return control.NewCommandHandler(pool, q.driver, 3*time.Second)
	}
	first := q.start(a.ctx, q.first, dim(a, 15))
	select {
	case <-q.driver.entered:
	case <-time.After(time.Second):
		t.Fatal("first dispatch missing")
	}
	b, c := dim(a, 25), dim(a, 35)
	second := q.start(a.ctx, newWorker(), b)
	q.waitPending(t, b)
	third := q.start(a.ctx, newWorker(), c)
	q.waitPending(t, c)
	replay := q.start(a.ctx, q.first, b)
	q.release()
	if err := <-first; err != nil {
		t.Fatal(err)
	}
	resume()
	for _, done := range []<-chan error{second, third, replay} {
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	}
	if q.driver.count.Load() != 3 {
		t.Fatal("duplicate dispatch or dropped adjustment")
	}
	for _, want := range []float64{25, 35} {
		if got := (<-q.driver.entered).Value; got != want {
			t.Fatalf("out of order: got %v want %v", got, want)
		}
	}
	var value, receipts, history int
	err := q.pool.QueryRow(a.ctx, `SELECT value::int,
            (SELECT count(*) FROM command_log WHERE item_id=$1),
            (SELECT count(*) FROM state_history WHERE item_id=$1)
        FROM capability_state WHERE item_id=$1 AND capability_key='brightness'`, a.lamp).Scan(&value, &receipts, &history)
	if err != nil || value != 35 || receipts != 3 || history != 3 {
		t.Fatalf("state=%d receipts=%d history=%d err=%v", value, receipts, history, err)
	}
}

func parkDevice(t *testing.T, q *adjustmentTest) {
	t.Helper()
	if _, err := q.pool.Exec(q.home.ctx, `INSERT INTO control_device(item_id,lease_owner,lease_until)
	      VALUES($1,gen_random_uuid(),clock_timestamp()+interval '30 seconds')`, q.home.lamp); err != nil {
		t.Fatal(err)
	}
	// Any command that bypasses a check will complete immediately.
	q.release()
}

func TestAdjustmentQueueIsBoundedAndRejectionsStayFinal(t *testing.T) {
	q := newAdjustmentTest(t)
	a := q.home
	parkDevice(t, q)
	if _, err := q.pool.Exec(a.ctx, `INSERT INTO command_log
		(request_id,household_id,item_id,capability_key,target,status,source,created_by,receipt_deadline)
		SELECT gen_random_uuid(),$1,$2,'brightness','1','timeout','manual',$3,clock_timestamp()+interval '30 seconds'
		FROM generate_series(1,4)`, a.id, a.lamp, a.admin); err != nil {
		t.Fatal(err)
	}
	full, timeout, automatic := dim(a, 40), dim(a, 50), dim(a, 60)
	automatic.Source = "automation"
	check := func(c control.Command, reason string) {
		t.Helper()
		ctx, cancel := context.WithTimeout(a.ctx, 2*time.Second)
		defer cancel()
		_, err := q.second.Handle(ctx, c)
		wantCode(t, err, "CONFLICT")
		if !strings.Contains(err.Error(), reason) {
			t.Fatalf("expected %s, got %v", reason, err)
		}
	}
	check(full, "队列已满")
	check(automatic, "设备正在处理")
	if _, err := q.pool.Exec(a.ctx, `UPDATE command_log SET completed_at=clock_timestamp(),receipt_deadline=NULL
		WHERE item_id=$1 AND completed_at IS NULL`, a.lamp); err != nil {
		t.Fatal(err)
	}
	check(timeout, "等待超时")
	if _, err := q.pool.Exec(a.ctx, `UPDATE control_device SET lease_owner=NULL,lease_until=NULL WHERE item_id=$1`, a.lamp); err != nil {
		t.Fatal(err)
	}
	check(full, "队列已满")
	check(timeout, "等待超时")
	check(automatic, "设备正在处理")
	if _, err := q.first.Handle(a.ctx, dim(a, 70)); err != nil {
		t.Fatal(err)
	}
	if q.driver.count.Load() != 1 {
		t.Fatal("old or rejected action reached the device")
	}
}

func TestAdjustmentKeepsOriginalIntentAndHonorsNewProtection(t *testing.T) {
	for _, tc := range []struct{ change, reason string }{
		{"newer", "较新的操作"}, {"same-time", "较新的操作"}, {"hold", "保护期"},
	} {
		t.Run(tc.change, func(t *testing.T) {
			q := newAdjustmentTest(t)
			a := q.home
			parkDevice(t, q)
			c := dim(a, 45)
			done := q.start(a.ctx, q.second, c)
			q.waitPending(t, c)
			// While the command waits, another process records a newer
			// user intent or a protection window before releasing the lease.
			if _, err := q.pool.Exec(a.ctx, `WITH released AS (
				UPDATE control_device SET lease_owner=NULL,lease_until=NULL WHERE item_id=$1 RETURNING item_id)
				INSERT INTO control_guard(item_id,capability_key,intent_at,hold_owner,hold_until)
				SELECT item_id,'brightness',CASE $2::text WHEN 'newer' THEN clock_timestamp()
						 WHEN 'same-time' THEN (SELECT created_at FROM command_log WHERE request_id=$4) END,
						CASE WHEN $2='hold' THEN $3::uuid END,
						CASE WHEN $2='hold' THEN clock_timestamp()+interval '1 minute' END FROM released`,
				a.lamp, tc.change, a.member, c.RequestID); err != nil {
				t.Fatal(err)
			}
			err := <-done
			wantCode(t, err, "CONFLICT")
			if !strings.Contains(err.Error(), tc.reason) || q.driver.count.Load() != 0 {
				t.Fatalf("wait overtook %s: %v", tc.reason, err)
			}
		})
	}
}

func TestAdjustmentRechecksAccessAndVersionAfterWaiting(t *testing.T) {
	for _, reason := range []string{"revoked", "version", "moved", "cancelled"} {
		t.Run(reason, func(t *testing.T) {
			q := newAdjustmentTest(t)
			a := q.home
			c := dim(a, 55)
			var denied atomic.Bool
			q.second.SetAuthorizer(func(context.Context, uuid.UUID, uuid.UUID, string, any) error {
				if denied.Load() {
					return errors.New("session revoked")
				}
				return nil
			})
			if reason == "version" {
				if err := q.pool.QueryRow(a.ctx, "INSERT INTO capability_state(item_id,capability_key,value,source,updated_at) VALUES($1,'brightness','10','manual',clock_timestamp()) RETURNING updated_at", a.lamp).Scan(&c.ExpectedUpdatedAt); err != nil {
					t.Fatal(err)
				}
			}
			first := q.start(a.ctx, q.first, dim(a, 30))
			select {
			case <-q.driver.entered:
			case <-time.After(time.Second):
				t.Fatal("first dispatch missing")
			}
			ctx, cancel := context.WithCancel(a.ctx)
			defer cancel()
			waiting := q.start(ctx, q.second, c)
			q.waitPending(t, c)
			code := "CONFLICT"
			switch reason {
			case "revoked":
				denied.Store(true)
				code = "FORBIDDEN"
			case "moved":
				if _, err := q.pool.Exec(a.ctx, "UPDATE item SET room_hash='other' WHERE id=$1", a.lamp); err != nil {
					t.Fatal(err)
				}
			case "cancelled":
				cancel()
			}
			q.release()
			if err := <-first; err != nil {
				t.Fatal(err)
			}
			err := <-waiting
			wantCode(t, err, code)
			if reason == "version" && !strings.Contains(err.Error(), "设备状态已变化") {
				t.Fatalf("missing version explanation: %v", err)
			}
			denied.Store(false)
			_, err = q.second.Handle(a.ctx, c)
			wantCode(t, err, code)
			if q.driver.count.Load() != 1 {
				t.Fatal("invalid or replayed adjustment reached the adapter")
			}
		})
	}
}
