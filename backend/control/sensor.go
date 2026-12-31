package control

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

type SensorReporter struct {
	pool        *pgxpool.Pool
	broadcaster Broadcaster

	// Optional fixed clock for the deterministic curve tests.
	simulatedAt time.Time
}

func NewSensorReporter(pool *pgxpool.Pool, broadcaster Broadcaster) *SensorReporter {
	return &SensorReporter{pool: pool, broadcaster: broadcaster}
}

func (r *SensorReporter) Report(ctx context.Context) error {
	rows, err := r.pool.Query(ctx, `SELECT DISTINCT i.household_id FROM item i JOIN item_type t ON i.type_key=t.key
 WHERE t.driver='simulator' AND i.type_key IN ('sensor_th','sensor_lux','sensor_pir')`)
	if err != nil {
		return err
	}
	homes, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return err
	}
	var failures error
	for _, hh := range homes {
		if err := r.Refresh(store.WithHousehold(ctx, hh)); err != nil {
			failures = errors.Join(failures, err)
		}
	}
	return failures
}

func (r *SensorReporter) Refresh(ctx context.Context) error {
	_, err := r.apply(ctx, 0)
	return err
}

func (r *SensorReporter) Advance(ctx context.Context, minutes int) (time.Time, error) {
	if minutes < 1 || minutes > 1440 {
		return time.Time{}, errors.New("仿真时长超出范围")
	}
	return r.apply(ctx, minutes)
}

func (r *SensorReporter) now() time.Time {
	if r.simulatedAt.IsZero() {
		return time.Now()
	}
	return r.simulatedAt
}

type simulatedItem struct {
	ID   uuid.UUID
	Kind string
}

func (r *SensorReporter) apply(ctx context.Context, minutes int) (time.Time, error) {
	hh := store.HouseholdFrom(ctx)
	tx, err := r.pool.Begin(ctx)
	if err != nil {
		return time.Time{}, err
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, "INSERT INTO simulation_clock(household_id) VALUES($1) ON CONFLICT DO NOTHING", hh); err != nil {
		return time.Time{}, err
	}
	var offset int64
	var zone string
	if err = tx.QueryRow(ctx, `SELECT c.offset_minutes,h.time_zone FROM simulation_clock c JOIN household h ON h.id=c.household_id
  WHERE h.id=$1 FOR UPDATE OF c`, hh).Scan(&offset, &zone); err != nil {
		return time.Time{}, err
	}
	if minutes != 0 {
		offset += int64(minutes)
		if _, err = tx.Exec(ctx, "UPDATE simulation_clock SET offset_minutes=$2 WHERE household_id=$1", hh, offset); err != nil {
			return time.Time{}, err
		}
	}
	loc, err := time.LoadLocation(zone)
	if err != nil {
		return time.Time{}, err
	}
	simTime := r.now().In(loc).Add(time.Duration(offset) * time.Minute)
	rows, err := tx.Query(ctx, `SELECT i.id,i.type_key FROM item i JOIN item_type t ON t.key=i.type_key
 WHERE i.household_id=$1 AND t.driver='simulator' AND i.type_key IN ('sensor_th','sensor_lux','sensor_pir') ORDER BY i.id FOR SHARE OF i`, hh)
	if err != nil {
		return time.Time{}, err
	}
	sensors, err := pgx.CollectRows(rows, pgx.RowToStructByPos[simulatedItem])
	if err != nil {
		return time.Time{}, err
	}
	var updates []sensorUpdate
	now := time.Now()
	for _, sensor := range sensors {
		if _, err = tx.Exec(ctx, "INSERT INTO control_device(item_id) VALUES($1) ON CONFLICT DO NOTHING", sensor.ID); err != nil {
			return time.Time{}, err
		}
		var override *bool
		var fresh bool
		if err = tx.QueryRow(ctx, `SELECT CASE WHEN simulated_until>clock_timestamp() THEN simulated_occupied END,
   coalesce(last_read_at>clock_timestamp()-interval '25 seconds',false) AND (simulated_until IS NULL OR simulated_until>clock_timestamp())
   FROM control_device WHERE item_id=$1 FOR UPDATE`, sensor.ID).Scan(&override, &fresh); err != nil {
			return time.Time{}, err
		}
		if fresh && minutes == 0 {
			continue
		}
		if sensor.Kind == "sensor_pir" && override == nil {
			if _, err = tx.Exec(ctx, "UPDATE control_device SET simulated_until=NULL,simulated_occupied=NULL WHERE item_id=$1 AND simulated_until IS NOT NULL", sensor.ID); err != nil {
				return time.Time{}, err
			}
		}
		emit := func(k string, v any) {
			updates = append(updates, sensorUpdate{householdID: hh, itemID: sensor.ID, key: k, value: v})
		}
		switch sensor.Kind {
		case "sensor_th":
			emit("temperature", math.Round(dailyCurveAt(simTime, 25, 3)*10)/10)
			emit("humidity", math.Round(dailyCurveAt(simTime, 55, -12)*10)/10)
		case "sensor_lux":
			emit("illuminance", illuminanceAt(simTime))
		case "sensor_pir":
			occupied := occupiedWindowAt(simTime)
			if override != nil {
				occupied = *override
			}
			emit("occupied", occupied)
		}
	}
	for _, u := range updates {
		value, _ := json.Marshal(u.value)
		if err = writeObservation(ctx, tx, u.itemID, u.key, value, "device", now); err != nil {
			return time.Time{}, err
		}
	}
	if err = tx.Commit(ctx); err != nil {
		return time.Time{}, err
	}
	if r.broadcaster != nil {
		for _, u := range updates {
			r.broadcaster.Broadcast(StateMessage{HouseholdID: u.householdID, ItemID: u.itemID, CapabilityKey: u.key, Value: u.value, Source: "device", UpdatedAt: now})
		}
	}
	return simTime, nil
}

type sensorUpdate struct {
	householdID uuid.UUID
	itemID      uuid.UUID
	key         string
	value       any
}

func hourOfDayAt(t time.Time) float64 {
	return float64(t.Hour()) + float64(t.Minute())/60
}

// illuminanceAt 按 6–19 点的日照正弦给照度，夜间 20 lux。
func illuminanceAt(t time.Time) int {
	hour := hourOfDayAt(t)
	if hour < 6 || hour >= 19 {
		return 20
	}
	return int(math.Round(200 + 1000*math.Sin(math.Pi*(hour-6)/13)))
}

// dailyCurveAt 返回 mean + amp*sin(2π(h-9)/24)：9 点取 mean，15 点取 mean+amp，3 点取 mean-amp。
func dailyCurveAt(t time.Time, mean, amp float64) float64 {
	return mean + amp*math.Sin(2*math.Pi*(hourOfDayAt(t)-9)/24)
}

func occupiedWindowAt(t time.Time) bool {
	hour := t.Hour()
	return hour >= 7 && hour <= 22
}

func (r *SensorReporter) illuminance() int {
	return illuminanceAt(r.now())
}

func (r *SensorReporter) dailyCurve(mean, amp float64) float64 {
	return dailyCurveAt(r.now(), mean, amp)
}

// simulatedHour 供测试与 PIR 窗口使用（整点）。
func (r *SensorReporter) simulatedHour() int {
	return r.now().Hour()
}

func (r *SensorReporter) occupiedWindow() bool {
	return occupiedWindowAt(r.now())
}
