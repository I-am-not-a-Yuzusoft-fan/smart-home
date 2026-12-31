package control_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
)

const bindPhysical = `UPDATE item SET attrs=jsonb_build_object('binding',jsonb_build_object(
 'model','fixture','ip',$2::text,'deviceId',$3::text,'accessoryId',$3::text,'householdId',household_id))
 WHERE id=$1`

func checkBindingError(t *testing.T, err error, code, constraint string) {
	t.Helper()
	var pg *pgconn.PgError
	if !errors.As(err, &pg) || pg.Code != code || pg.ConstraintName != constraint {
		t.Fatalf("want %s %s, got %v", code, constraint, err)
	}
}

func TestPhysicalTargetHasOneOwnerAcrossHomes(t *testing.T) {
	pool := openTestPool(t)
	a, b := addHome(t, pool), addHome(t, pool)
	for _, tc := range []struct{ kind, one, two string }{
		{"mijia_desk_lamp", "00047396", " 47396 "},
		{"mijia_desk_lamp", "test-lamp", "TEST-LAMP"},
		{"homekit_desk_lamp", "AA:BB:01", " aa:bb:01 "},
	} {
		t.Run(tc.kind, func(t *testing.T) {
			ids := [2]uuid.UUID{uuid.New(), uuid.New()}
			a.addDevice(t, pool, ids[0], tc.kind)
			b.addDevice(t, pool, ids[1], tc.kind)
			start := make(chan struct{})
			results := make(chan error, 2)
			for i, target := range []string{tc.one, tc.two} {
				go func() {
					<-start
					_, err := pool.Exec(a.ctx, bindPhysical, ids[i], []string{"192.0.2.1", "192.0.2.2"}[i], target)
					results <- err
				}()
			}
			close(start)
			first, second := <-results, <-results
			if first != nil {
				first, second = second, first
			}
			if first != nil {
				t.Fatal(first)
			}
			checkBindingError(t, second, "23505", "physical_target_owner")
			// Neither a different protocol, an identical name, an unbound
			// placeholder nor simulator metadata is a physical alias.
			for _, lamp := range []uuid.UUID{a.lamp, b.lamp} {
				if _, err := pool.Exec(a.ctx, bindPhysical, lamp, "192.0.2.1", tc.one); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := pool.Exec(a.ctx, "UPDATE item SET attrs='{}' WHERE id=$1 OR id=$2", ids[0], ids[1]); err != nil {
				t.Fatal(err)
			}
			if _, err := pool.Exec(b.ctx, bindPhysical, ids[1], "192.0.2.2", tc.two); err != nil {
				t.Fatal(err)
			}
			other := uuid.New()
			b.addDevice(t, pool, other, tc.kind)
			if _, err := pool.Exec(b.ctx, bindPhysical, other, "192.0.2.3", tc.one); err != nil {
				checkBindingError(t, err, "23505", "physical_target_owner")
			} else {
				t.Fatal("a second item could bypass device occupancy in the same home")
			}
		})
	}
}

func TestUnverifiedOrBusyPhysicalTargetIsNotReusable(t *testing.T) {
	pool := openTestPool(t)
	a := addHome(t, pool)
	driver := &countingAdapter{}
	h := control.NewCommandHandler(pool, driver, time.Second)
	id := uuid.New()
	a.addDevice(t, pool, id, "mijia_desk_lamp")
	c := a.light(true)
	c.ItemID = id
	_, err := h.Handle(a.ctx, c)
	wantCode(t, err, "VALIDATION_FAILED")
	if !strings.Contains(err.Error(), "重新绑定") || driver.sends.Load() != 0 {
		t.Fatalf("unbound target reached the adapter or lacks actionable feedback: %v", err)
	}
	if _, err := pool.Exec(a.ctx, bindPhysical, id, "192.0.2.1", "48214"); err != nil {
		t.Fatal(err)
	}
	c.RequestID = uuid.New()
	c.BeforeDispatch = func(ctx context.Context) error {
		_, err := pool.Exec(ctx, bindPhysical, id, "192.0.2.3", "48215")
		checkBindingError(t, err, "55P03", "physical_binding_busy")
		_, err = pool.Exec(ctx, "DELETE FROM item WHERE id=$1", id)
		checkBindingError(t, err, "55P03", "physical_binding_busy")
		return nil
	}
	if _, err := h.Handle(a.ctx, c); err != nil || driver.sends.Load() != 1 {
		t.Fatalf("confirmed target: %v", err)
	}
	if _, err := pool.Exec(a.ctx, "DELETE FROM item WHERE id=$1", id); err != nil {
		t.Fatal(err)
	}
}

func TestDuplicateLegacyBindingsAreQuarantinedWithoutPickingAWinner(t *testing.T) {
	pool := openTestPool(t)
	a, b := addHome(t, pool), addHome(t, pool)
	// This test's disposable schema models the pre-migration catalog.
	if _, err := pool.Exec(a.ctx, "DROP INDEX IF EXISTS physical_target_owner, mijia_link_owner"); err != nil {
		t.Fatal(err)
	}
	ids := []uuid.UUID{uuid.New(), uuid.New()}
	for i, home := range []testHome{a, b} {
		home.addDevice(t, pool, ids[i], "mijia_desk_lamp")
		if _, err := pool.Exec(home.ctx, bindPhysical, ids[i], "192.0.2.4", "624493"); err != nil {
			t.Fatal(err)
		}
	}
	sql, err := os.ReadFile(filepath.Join("..", "..", "sql", "0020_physical_bindings.sql"))
	if err != nil {
		t.Fatal(err)
	}
	identity, err := os.ReadFile(filepath.Join("..", "..", "sql", "0025_mijia_identity.sql"))
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		for _, migration := range [][]byte{sql, identity} {
			if _, err = pool.Exec(a.ctx, string(migration)); err != nil {
				t.Fatal(err)
			}
		}
	}
	driver := &countingAdapter{}
	h := control.NewCommandHandler(pool, driver, time.Second)
	for i, home := range []testHome{a, b} {
		var ok bool
		err := pool.QueryRow(home.ctx, `SELECT NOT(i.attrs ? 'binding') AND q.original_binding->>'deviceId'='624493'
			FROM item i JOIN physical_binding_quarantine q ON q.item_id=i.id AND q.household_id=i.household_id
			WHERE i.id=$1`, ids[i]).Scan(&ok)
		if err != nil || !ok {
			t.Fatalf("missing audit record or automatic selection: %v", err)
		}
		c := home.light(true)
		c.ItemID = ids[i]
		_, err = h.Handle(home.ctx, c)
		wantCode(t, err, "VALIDATION_FAILED")
	}
	if driver.sends.Load() != 0 {
		t.Fatal("a quarantined binding became active")
	}
	if _, err := pool.Exec(a.ctx, bindPhysical, ids[0], "192.0.2.4", "624493"); err != nil {
		t.Fatal(err)
	}
	_, err = pool.Exec(b.ctx, bindPhysical, ids[1], "192.0.2.4", "624493")
	checkBindingError(t, err, "23505", "physical_target_owner")
}

type diagnosticCalls struct {
	countingAdapter
	calls int
}

func (d *diagnosticCalls) Probe(context.Context, string, device.Binding) (device.ProbeResult, error) {
	d.calls++
	return device.ProbeResult{OK: true}, nil
}

func (d *diagnosticCalls) Pair(context.Context, string, device.Binding, string) (device.ProbeResult, error) {
	d.calls++
	return device.ProbeResult{OK: true}, nil
}

func TestForeignPhysicalDiagnosticsStopBeforeAdapter(t *testing.T) {
	pool := openTestPool(t)
	a, b := addHome(t, pool), addHome(t, pool)
	driver := &diagnosticCalls{}
	h := control.NewCommandHandler(pool, driver, time.Second)
	for _, kind := range []string{"mijia_desk_lamp", "homekit_desk_lamp"} {
		id := uuid.New()
		a.addDevice(t, pool, id, kind)
		if _, err := pool.Exec(a.ctx, bindPhysical, id, "192.0.2.2", "AA11"); err != nil {
			t.Fatal(err)
		}
	}
	binding := map[string]any{"deviceId": "aa11", "accessoryId": "aa11", "householdId": a.id.String()}
	_, err := h.Probe(b.ctx, "mijia-lan", binding)
	wantCode(t, err, "CONFLICT")
	_, err = h.Pair(b.ctx, "homekit-lan", binding, "11122333")
	wantCode(t, err, "CONFLICT")
	_, err = h.Pair(b.ctx, "homekit-lan", map[string]any{"name": "客厅设备"}, "11122333")
	wantCode(t, err, "VALIDATION_FAILED")
	if driver.calls != 0 {
		t.Fatal("foreign diagnostic reached the adapter")
	}
	if _, err = h.Probe(a.ctx, "mijia-lan", binding); err != nil || driver.calls != 1 {
		t.Fatalf("authorized diagnostic: %v", err)
	}
}
