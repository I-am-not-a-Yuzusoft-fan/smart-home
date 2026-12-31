package control_test

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Tests run against disposable schemas. Each home intentionally uses the same room geometry.
type testHome struct {
	ctx                     context.Context
	id, admin, member, lamp uuid.UUID
}

func addHome(t *testing.T, pool *pgxpool.Pool) testHome {
	t.Helper()
	h := testHome{id: uuid.New(), admin: uuid.New(), member: uuid.New(), lamp: uuid.New()}
	h.ctx = store.WithHousehold(context.Background(), h.id)
	if _, err := pool.Exec(h.ctx, "INSERT INTO household(id,name,invite_token) VALUES($1,'隔离家庭',$2)", h.id, uuid.NewString()); err != nil {
		t.Fatal(err)
	}
	for _, a := range []struct {
		id   uuid.UUID
		role string
	}{{h.admin, "admin"}, {h.member, "member"}} {
		if _, err := pool.Exec(h.ctx, "INSERT INTO app_user(id,household_id,username,display_name,password_hash,role) VALUES($1,$2,$3,'测试','no-login',$4)", a.id, h.id, uuid.NewString(), a.role); err != nil {
			t.Fatal(err)
		}
	}
	h.addDevice(t, pool, h.lamp, "ceiling_light")
	return h
}

func (h testHome) addDevice(t *testing.T, pool *pgxpool.Pool, id uuid.UUID, key string) {
	t.Helper()
	if _, err := pool.Exec(h.ctx, "INSERT INTO item (id,household_id,name,type_key,room_hash) VALUES($1,$2,'客厅设备',$3,'2a6c15cc655eea79')", id, h.id, key); err != nil {
		t.Fatal(err)
	}
}
func (h testHome) light(on bool) control.Command {
	return control.Command{RequestID: uuid.New(), ItemID: h.lamp, CapabilityKey: "on", Value: on, CreatedBy: h.admin}
}

func wantCode(t *testing.T, err error, code string) {
	t.Helper()
	var ce *control.CommandError
	if !errors.As(err, &ce) || ce.Code != code {
		t.Fatalf("want %s, got %v", code, err)
	}
}

func TestHistoryRequiresSameHousehold(t *testing.T) {
	pool := openTestPool(t)
	a, b := addHome(t, pool), addHome(t, pool)
	h := control.NewCommandHandler(pool, device.NewSimulatorAdapter(0, 0), time.Second)
	if _, err := h.Handle(a.ctx, a.light(true)); err != nil {
		t.Fatal(err)
	}
	for _, q := range []struct {
		ctx      context.Context
		expected int
	}{{a.ctx, 1}, {b.ctx, 0}} {
		got, err := h.ListHistory(q.ctx, a.lamp, nil, 10)
		if err != nil || len(got) != q.expected {
			t.Fatalf("history count %d, want %d, err %v", len(got), q.expected, err)
		}
	}
}

func TestReceiptIsBoundToHouseholdActorAndIntent(t *testing.T) {
	pool := openTestPool(t)
	a, b := addHome(t, pool), addHome(t, pool)
	h := control.NewCommandHandler(pool, device.NewSimulatorAdapter(0, 0), time.Second)
	first := a.light(true)
	if _, err := h.Handle(a.ctx, first); err != nil {
		t.Fatal(err)
	}
	if _, err := h.Handle(a.ctx, a.light(false)); err != nil {
		t.Fatal(err)
	}
	replay, err := h.Handle(a.ctx, first)
	if err != nil || replay.Value != true {
		t.Fatalf("replayed receipt must be the first confirmed result, got %+v, err %v", replay, err)
	}
	changed := first
	changed.Value = false
	another := first
	another.CreatedBy = a.member
	foreign := b.light(true)
	foreign.RequestID = first.RequestID
	for _, q := range []struct {
		ctx context.Context
		cmd control.Command
	}{{a.ctx, changed}, {a.ctx, another}, {b.ctx, foreign}} {
		result, err := h.Handle(q.ctx, q.cmd)
		wantCode(t, err, "CONFLICT")
		if result.Value != nil {
			t.Fatal("mismatched receipt leaked")
		}
	}
	_, err = h.Handle(b.ctx, first)
	wantCode(t, err, "NOT_FOUND")
	states, err := h.ListStates(a.ctx, a.lamp)
	if err != nil || len(states) != 1 || string(states[0].Value) != "false" {
		t.Fatalf("retry overwrote a newer intent: %+v %v", states, err)
	}
}

type blockedAdapter struct {
	entered chan device.Command
	release chan struct{}
	count   atomic.Int32
}

func (a *blockedAdapter) Dispatch(ctx context.Context, cmd device.Command) (any, error) {
	a.count.Add(1)
	select {
	case a.entered <- cmd:
	default:
	}
	select {
	case <-ctx.Done():
		return nil, device.ErrTimeout
	case <-a.release:
		return cmd.Value, nil
	}
}

func TestOutstandingDeviceIOReleasesTheOnlyConnection(t *testing.T) {
	pool := openTestPool(t)
	a := addHome(t, pool)
	cfg := pool.Config()
	cfg.MaxConns = 1
	single, err := pgxpool.NewWithConfig(a.ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer single.Close()
	dev := &blockedAdapter{entered: make(chan device.Command, 1), release: make(chan struct{})}
	h := control.NewCommandHandler(single, dev, time.Second*4)
	cmd := a.light(true)
	done := make(chan error, 1)
	go func() { _, err := h.Handle(a.ctx, cmd); done <- err; close(done) }()
	defer func() {
		close(dev.release)
		if err := <-done; err != nil {
			t.Error(err)
		}
	}()
	select {
	case <-dev.entered:
	case err := <-done:
		t.Fatalf("command did not reach adapter: %v", err)
	case <-time.After(time.Second * 3):
		t.Fatal("dispatch blocked")
	}
	ctx, cancel := context.WithTimeout(a.ctx, time.Second)
	defer cancel()
	if _, err := h.ListStates(ctx, a.lamp); err != nil {
		t.Fatalf("device I/O held the only DB connection: %v", err)
	}
	status, err := h.Safety(ctx, a.admin, a.lamp)
	if err != nil || !status.InProgress || status.LastResult != "" {
		t.Fatalf("in-flight request misreported: %+v %v", status, err)
	}
}

func TestTwoWorkersDispatchSameIntentOnlyOnce(t *testing.T) {
	pool := openTestPool(t)
	a := addHome(t, pool)
	dev := &blockedAdapter{entered: make(chan device.Command, 1), release: make(chan struct{})}
	blue := control.NewCommandHandler(pool, dev, 3*time.Second)
	green := control.NewCommandHandler(pool, dev, 3*time.Second)
	cmd := a.light(true)
	const n = 20
	replies := make(chan error, n)
	for i := 0; i < n; i++ {
		worker := blue
		if i%2 == 0 {
			worker = green
		}
		go func() {
			r, e := worker.Handle(a.ctx, cmd)
			if e == nil && r.Value != true {
				e = errors.New("bad replay")
			}
			replies <- e
		}()
	}
	select {
	case <-dev.entered:
		_, err := green.Handle(a.ctx, a.light(false))
		wantCode(t, err, "CONFLICT")
	case <-time.After(2 * time.Second):
		t.Error("no command admitted")
	}
	close(dev.release)
	for i := 0; i < n; i++ {
		if e := <-replies; e != nil {
			t.Errorf("replay #%d: %v", i, e)
		}
	}
	if n := dev.count.Load(); n != 1 {
		t.Fatalf("%d duplicate sends", n)
	}
}

type lostAck struct{ calls atomic.Int32 }

func (a *lostAck) Dispatch(ctx context.Context, c device.Command) (any, error) {
	if a.calls.Add(1) == 1 {
		return nil, device.ErrTimeout
	}
	return c.Value, nil
}

func TestLostReceiptCannotRevertLaterHouseholdIntent(t *testing.T) {
	pool := openTestPool(t)
	a := addHome(t, pool)
	adapter := &lostAck{}
	blue, green := control.NewCommandHandler(pool, adapter, time.Second), control.NewCommandHandler(pool, adapter, time.Second)
	first := a.light(true)
	_, err := blue.Handle(a.ctx, first)
	wantCode(t, err, "DEVICE_TIMEOUT")
	if s, err := green.Safety(a.ctx, a.member, a.lamp); err != nil || s.InProgress || s.LastResult != "timeout" || s.LastConfirmedAt != nil {
		t.Fatalf("must remain unverified: %+v, %v", s, err)
	}
	later := a.light(false)
	later.CreatedBy = a.member
	if _, err = green.Handle(a.ctx, later); err != nil {
		t.Fatal(err)
	}
	_, err = green.Handle(a.ctx, first)
	wantCode(t, err, "DEVICE_TIMEOUT")
	st, err := blue.ListStates(a.ctx, a.lamp)
	if err != nil || len(st) != 1 || string(st[0].Value) != "false" || adapter.calls.Load() != 2 {
		t.Fatalf("lost receipt reissued, state %+v, err %v", st, err)
	}
}
