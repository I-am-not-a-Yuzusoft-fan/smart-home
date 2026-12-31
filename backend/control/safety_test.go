package control_test

import (
	"testing"
	"time"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
	"github.com/google/uuid"
)

func TestHoldSurvivesInstanceSwitchAndRequiresOwnerOrAdmin(t *testing.T) {
	pool := openTestPool(t)
	a, b := addHome(t, pool), addHome(t, pool)
	h := control.NewCommandHandler(pool, device.NewSimulatorAdapter(0, 0), time.Second)
	second := control.NewCommandHandler(pool, device.NewSimulatorAdapter(0, 0), time.Second)
	hold := control.SafetyChange{CapabilityKey: "on", Minutes: 10}
	if err := h.UpdateSafety(a.ctx, a.admin, a.lamp, hold); err != nil {
		t.Fatal(err)
	}
	status, err := second.Safety(a.ctx, a.member, a.lamp)
	if err != nil || len(status.Holds) != 1 || status.Holds[0].Mine {
		t.Fatalf("expected a hold by a different home member, got %+v, %v", status, err)
	}
	if _, err := second.Safety(b.ctx, b.admin, a.lamp); err == nil {
		t.Fatal("foreign read of protected item")
	}
	hold.Minutes = 0
	wantCode(t, second.UpdateSafety(a.ctx, a.member, a.lamp, hold), "FORBIDDEN")
	wantCode(t, second.UpdateSafety(store.WithAccess(a.ctx, store.AccessPolicy{Restricted: true}, time.UTC), a.admin, a.lamp, hold), "FORBIDDEN")
	cmd := a.light(true)
	cmd.Source = "automation"
	_, err = second.Handle(a.ctx, cmd)
	wantCode(t, err, "CONFLICT")
	cmd = a.light(true)
	cmd.CreatedBy = a.member
	_, err = second.Handle(a.ctx, cmd)
	wantCode(t, err, "CONFLICT")
	if err := second.UpdateSafety(a.ctx, a.admin, a.lamp, hold); err != nil {
		t.Fatal(err)
	}
	if _, err = h.Handle(a.ctx, cmd); err == nil {
		t.Fatal("old request must not be revived after release")
	}
	cmd.RequestID = uuid.New()
	if _, err = h.Handle(a.ctx, cmd); err != nil {
		t.Fatal(err)
	}
	status, err = second.Safety(a.ctx, a.member, a.lamp)
	if err != nil || status.LastResult != "ok" || status.LastSource != "manual" || status.LastAttemptAt == nil || status.LastChangedAt == nil || status.LastConfirmedAt == nil || len(status.Holds) != 0 {
		t.Fatalf("missing confirmation: %+v, %v", status, err)
	}
}

func TestSimulatedOccupancyAndTimeRemainInHousehold(t *testing.T) {
	pool := openTestPool(t)
	a, b := addHome(t, pool), addHome(t, pool)
	ap, bp := uuid.New(), uuid.New()
	a.addDevice(t, pool, ap, "sensor_pir")
	b.addDevice(t, pool, bp, "sensor_pir")
	reporter := control.NewSensorReporter(pool, nil)
	h := control.NewCommandHandler(pool, device.NewSimulatorAdapter(0, 0), time.Second)
	occupied := true
	change := control.SafetyChange{CapabilityKey: "occupied", Minutes: 20, SimulatedOccupied: &occupied}
	wantCode(t, h.UpdateSafety(a.ctx, a.member, ap, change), "FORBIDDEN")
	if err := h.UpdateSafety(a.ctx, a.admin, ap, change); err != nil {
		t.Fatal(err)
	}
	if _, err := reporter.Advance(a.ctx, 360); err != nil {
		t.Fatal(err)
	}
	states, err := h.ListStates(a.ctx, ap)
	if err != nil || len(states) != 1 || string(states[0].Value) != "true" {
		t.Fatalf("occupancy lost after simulation: %+v %v", states, err)
	}
	if st, err := h.ListStates(b.ctx, bp); err != nil || len(st) != 0 {
		t.Fatalf("foreign household simulation changed: %+v, %v", st, err)
	}
	env := control.NewSimEnvStore()
	env.Scoped(a.ctx).Set("summer", nil, nil, time.Now())
	if env.Scoped(b.ctx).Get(time.Now()).Season != "auto" {
		t.Fatal("season crossed households")
	}
}

func TestQuietVolumeAppliesToAllEntrypoints(t *testing.T) {
	pool := openTestPool(t)
	a := addHome(t, pool)
	tv := uuid.New()
	a.addDevice(t, pool, tv, "smart_tv")
	if _, err := pool.Exec(a.ctx, `UPDATE household SET quiet_start=to_char(now() AT TIME ZONE 'UTC'-interval '1 hour','HH24:MI'),
 quiet_end=to_char(now() AT TIME ZONE 'UTC'+interval '1 hour','HH24:MI'),quiet_volume=20,time_zone='UTC' WHERE id=$1`, a.id); err != nil {
		t.Fatal(err)
	}
	setStateForTest(t, pool, tv, "volume", 50)
	h := control.NewCommandHandler(pool, device.NewSimulatorAdapter(0, 0), time.Second)
	r := control.NewModeRunner(pool, h, nil)
	issue := func(key string, v any, source string) error {
		_, err := h.Handle(a.ctx, control.Command{RequestID: uuid.New(), CreatedBy: a.admin, ItemID: tv, CapabilityKey: key, Value: v, Source: source})
		return err
	}
	for _, src := range []string{"manual", "automation"} {
		wantCode(t, issue("volume", float64(52), src), "CONFLICT")
		wantCode(t, issue("on", true, src), "CONFLICT")
	}
	mode := createScene(t, r, a, control.ModeNode{NodeID: "raise", Type: "action", ItemID: &tv, Capability: "volume", Value: 52})
	started, err := r.Start(a.ctx, mode, a.admin, "manual")
	if err != nil {
		t.Fatal(err)
	}
	final := awaitScene(t, r, a.ctx, uuid.UUID(started.Run.ID.Bytes))
	if final.Steps[0].Status != "skipped" {
		t.Fatalf("mode bypassed quiet hours: %+v", final)
	}
	for _, v := range []float64{40, 20, 0, 20} {
		if err := issue("volume", v, "manual"); err != nil {
			t.Fatalf("lowering/mute blocked for %.0f: %v", v, err)
		}
	}
	if err := issue("on", true, "manual"); err != nil {
		t.Fatal(err)
	}
}

func TestSwitchCooldownAndHardwareTelemetry(t *testing.T) {
	pool := openTestPool(t)
	a := addHome(t, pool)
	h := control.NewCommandHandler(pool, device.NewSimulatorAdapter(0, 0), time.Second)
	if _, err := pool.Exec(a.ctx, `UPDATE item SET attrs='{"minSwitchSeconds":30,"maxDeviceTemperature":60}'::jsonb WHERE id=$1`, a.lamp); err != nil {
		t.Fatal(err)
	}
	start := func() error { _, err := h.Handle(a.ctx, a.light(true)); return err }
	setStateForTest(t, pool, a.lamp, "color_temp", 4000)
	setStateForTest(t, pool, a.lamp, "temperature", 22)
	wantCode(t, start(), "CONFLICT")
	setStateForTest(t, pool, a.lamp, "device_temperature", 60)
	wantCode(t, start(), "CONFLICT")
	setStateForTest(t, pool, a.lamp, "device_temperature", 40)
	if _, err := pool.Exec(a.ctx, `UPDATE capability_state SET updated_at=now()-interval '2 minutes' WHERE item_id=$1 AND capability_key='device_temperature'`, a.lamp); err != nil {
		t.Fatal(err)
	}
	wantCode(t, start(), "CONFLICT")
	setStateForTest(t, pool, a.lamp, "device_temperature", 39)
	if err := start(); err != nil {
		t.Fatal(err)
	}
	setStateForTest(t, pool, a.lamp, "overheated", true)
	wantCode(t, start(), "CONFLICT")
	if _, err := h.Handle(a.ctx, a.light(false)); err != nil {
		t.Fatalf("safe stop blocked: %v", err)
	}
	setStateForTest(t, pool, a.lamp, "overheated", false)
	wantCode(t, start(), "CONFLICT")
	if _, err := pool.Exec(a.ctx, `UPDATE control_device SET last_off_at=now()-interval '31 seconds' WHERE item_id=$1`, a.lamp); err != nil {
		t.Fatal(err)
	}
	if err := start(); err != nil {
		t.Fatalf("cooldown failed to release: %v", err)
	}
}

func TestPreviewRejectsStaleOrReboundDevice(t *testing.T) {
	pool := openTestPool(t)
	a := addHome(t, pool)
	h := control.NewCommandHandler(pool, device.NewSimulatorAdapter(0, 0), time.Second)
	setStateForTest(t, pool, a.lamp, "on", false)
	states, err := h.ListStates(a.ctx, a.lamp)
	if err != nil || len(states) != 1 {
		t.Fatal(err)
	}
	old := states[0].UpdatedAt.Time
	cmd := a.light(true)
	cmd.Source = "automation"
	cmd.SimulatorOnly = true
	cmd.ExpectedUpdatedAt = &old
	if _, err := pool.Exec(a.ctx, `UPDATE capability_state SET updated_at=updated_at+interval '1 second' WHERE item_id=$1`, a.lamp); err != nil {
		t.Fatal(err)
	}
	_, err = h.Handle(a.ctx, cmd)
	wantCode(t, err, "CONFLICT")
	if _, err := pool.Exec(a.ctx, `UPDATE item SET attrs='{"binding":{"driver":"test"}}'::jsonb WHERE id=$1`, a.lamp); err != nil {
		t.Fatal(err)
	}
	cmd.RequestID = uuid.New()
	cmd.ExpectedUpdatedAt = nil
	_, err = h.Handle(a.ctx, cmd)
	wantCode(t, err, "FORBIDDEN")
}

func TestAutomationNeverOperatesLocksOrSockets(t *testing.T) {
	pool := openTestPool(t)
	a := addHome(t, pool)
	h := control.NewCommandHandler(pool, device.NewSimulatorAdapter(0, 0), time.Second)
	r := control.NewModeRunner(pool, h, nil)
	for kind, key := range map[string]string{"smart_lock": "locked", "smart_plug": "on"} {
		id := uuid.New()
		a.addDevice(t, pool, id, kind)
		_, err := h.Handle(a.ctx, control.Command{RequestID: uuid.New(), ItemID: id, CreatedBy: a.admin, CapabilityKey: key, Value: true, Source: "automation"})
		wantCode(t, err, "FORBIDDEN")
		wantCode(t, h.UpdateSafety(a.ctx, a.admin, id, control.SafetyChange{CapabilityKey: key, Minutes: 10}), "FORBIDDEN")
		mode := insertTempModeForHousehold(t, pool, a, control.ModeDefinition{Version: 1, Steps: []control.ModeNode{{NodeID: "forbidden", Type: "action", ItemID: &id, Capability: key, Value: true}}})
		_, err = r.Start(a.ctx, mode, a.admin, "manual")
		wantCode(t, err, "FORBIDDEN")
	}
}
