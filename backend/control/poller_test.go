package control_test

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

type testPoller struct {
	calls    atomic.Int32
	foreign  atomic.Bool
	expected uuid.UUID
	entered  chan struct{}
	release  chan struct{}
}

func (*testPoller) Name() string { return "homekit-lan" }
func (*testPoller) Open(context.Context, device.Binding) (device.Adapter, error) {
	return nil, device.ErrUnavailable
}
func (*testPoller) Probe(context.Context, device.Binding) (device.ProbeResult, error) {
	return device.ProbeResult{}, device.ErrUnavailable
}
func (*testPoller) Close() error { return nil }
func (p *testPoller) PollState(ctx context.Context, b device.Binding) (map[string]any, error) {
	first := p.calls.Add(1) == 1
	if store.HouseholdFrom(ctx) != p.expected || b["householdId"] != p.expected.String() {
		p.foreign.Store(true)
	}
	if first {
		close(p.entered)
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-p.release:
		}
	}
	return map[string]any{"on": true, "color_temp": 3200, "secret": "not-a-capability"}, nil
}

func TestPollerIgnoresForgedBindingAndDoesNotDoubleCount(t *testing.T) {
	pool := openTestPool(t)
	a, b := addHome(t, pool), addHome(t, pool)
	lamp := uuid.New()
	a.addDevice(t, pool, lamp, "homekit_desk_lamp")
	if _, err := pool.Exec(a.ctx, `UPDATE item SET attrs=jsonb_build_object('binding',jsonb_build_object('householdId',$2::text)) WHERE id=$1`, lamp, b.id.String()); err != nil {
		t.Fatal(err)
	}
	driver := &testPoller{expected: a.id, entered: make(chan struct{}), release: make(chan struct{})}
	reg := device.NewRegistry()
	if err := reg.Register(driver); err != nil {
		t.Fatal(err)
	}
	polls := []*control.DevicePoller{control.NewDevicePoller(pool, reg, nil, nil), control.NewDevicePoller(pool, reg, nil, nil)}
	// Starting two goroutines at once does not guarantee that their DB
	// connections are ready in the same one-second sampling window. Hold the
	// first driver read open until the other replica has tried to claim it.
	firstPoll := make(chan error, 1)
	go func() { firstPoll <- polls[0].Poll(t.Context()) }()
	select {
	case <-driver.entered:
	case err := <-firstPoll:
		t.Fatalf("initial poll ended before reaching the driver: %v", err)
	case <-time.After(10 * time.Second):
		close(driver.release)
		t.Fatal("initial poll did not reach the driver")
	}
	// Expire the sample cooldown, but retain the active lease. Only the
	// lease itself should prevent a second call while the driver is busy.
	_, aged := pool.Exec(a.ctx, "UPDATE control_device SET last_poll_at=now()-interval '1 minute' WHERE item_id=$1", lamp)
	competing := polls[1].Poll(t.Context())
	close(driver.release)
	if err := <-firstPoll; err != nil || aged != nil || competing != nil {
		t.Fatalf("unexpected poll failure: %v, %v, %v", err, aged, competing)
	}
	if driver.foreign.Load() || driver.calls.Load() != 1 {
		t.Fatalf("poll scope invalid or duplicate, foreign=%v calls=%d", driver.foreign.Load(), driver.calls.Load())
	}
	h := control.NewCommandHandler(pool, device.NewSimulatorAdapter(0, 0), time.Second)
	first, err := h.Safety(a.ctx, a.admin, lamp)
	if err != nil || first.LastReadAt == nil || first.LastChangedAt == nil || first.DeviceTemperature != nil {
		t.Fatalf("safety status %+v err %v", first, err)
	}
	if _, err = pool.Exec(a.ctx, "UPDATE control_device SET last_poll_at=now()-interval '1 minute' WHERE item_id=$1", lamp); err != nil {
		t.Fatal(err)
	}
	if err = polls[1].Poll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if driver.calls.Load() != 2 {
		t.Fatalf("next sampling window did not produce exactly one new call: %d", driver.calls.Load())
	}
	second, err := h.Safety(a.ctx, a.admin, lamp)
	if err != nil || second.LastReadAt == nil || !second.LastReadAt.After(*first.LastReadAt) || !second.LastChangedAt.Equal(*first.LastChangedAt) {
		t.Fatalf("stable reading counted as change or reading missing: %+v %v", second, err)
	}
	rows, err := h.ListHistory(a.ctx, lamp, nil, 10)
	if err != nil || len(rows) != 2 {
		t.Fatalf("expected 2 changes across two polls, got %d, err %v", len(rows), err)
	}
}
