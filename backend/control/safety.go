package control

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/policy"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

type Hold struct {
	CapabilityKey string    `json:"capabilityKey"`
	Until         time.Time `json:"until"`
	Mine          bool      `json:"mine"`
}

type ManualOverride struct {
	CapabilityKey string    `json:"capabilityKey"`
	Until         time.Time `json:"until"`
}

type SafetyStatus struct {
	ManualOverrides     []ManualOverride `json:"manualOverrides,omitempty"`
	Holds               []Hold           `json:"holds"`
	InProgress          bool             `json:"inProgress"`
	LastPollAt          *time.Time       `json:"lastPollAt,omitempty"`
	DeviceTemperatureAt *time.Time       `json:"deviceTemperatureAt,omitempty"`
	LastAttemptAt       *time.Time       `json:"lastAttemptAt,omitempty"`
	LastReadAt          *time.Time       `json:"lastReadAt,omitempty"`
	LastChangedAt       *time.Time       `json:"lastChangedAt,omitempty"`
	LastConfirmedAt     *time.Time       `json:"lastConfirmedAt,omitempty"`
	LastResult          string           `json:"lastResult,omitempty"`
	LastSource          string           `json:"lastSource,omitempty"`
	LastError           string           `json:"lastError,omitempty"`
	DeviceTemperature   *float64         `json:"deviceTemperature,omitempty"`
	Overheated          *bool            `json:"overheated,omitempty"`
	SimulatedOccupied   *bool            `json:"simulatedOccupied,omitempty"`
	SimulatedUntil      *time.Time       `json:"simulatedUntil,omitempty"`
}
type SafetyChange struct {
	CapabilityKey     string
	Minutes           int
	SimulatedOccupied *bool
}

// Safety deliberately omits household member IDs, bindings and raw driver
// errors. Only recent hardware telemetry can supply a device temperature.
func (h *Handler) Safety(ctx context.Context, actor, item uuid.UUID) (SafetyStatus, error) {
	s := SafetyStatus{Holds: []Hold{}}
	if actor == uuid.Nil || !store.CanViewItem(ctx, item) || h.authorize != nil && h.authorize(ctx, actor, item, "", nil) != nil {
		return s, ErrForbidden
	}
	hh := store.HouseholdFrom(ctx)
	var temp, hot []byte
	err := h.pool.QueryRow(ctx, `
 SELECT log.created_at,d.last_read_at,d.last_changed_at,
    CASE WHEN log.status='ok' THEN log.completed_at END, coalesce(log.status,''),coalesce(log.source,''),
    CASE WHEN d.simulated_until>now() THEN d.simulated_occupied END,
    CASE WHEN d.simulated_until>now() THEN d.simulated_until END,
    coalesce(log.completed_at IS NULL AND log.receipt_deadline>now(),false),d.last_poll_at,reading.updated_at,reading.value,
    (SELECT value FROM capability_state WHERE item_id=i.id AND capability_key='overheated' AND source='device')
 FROM item i JOIN app_user a ON a.household_id=i.household_id AND a.id=$3
 LEFT JOIN control_device d ON d.item_id=i.id
 LEFT JOIN capability_state reading ON reading.item_id=i.id AND reading.capability_key='device_temperature'
     AND reading.source='device' AND reading.updated_at BETWEEN now()-interval '60 seconds' AND now()+interval '2 seconds'
 LEFT JOIN LATERAL (SELECT status,source,created_at,completed_at,receipt_deadline FROM command_log
    WHERE item_id=i.id AND household_id=i.household_id ORDER BY created_at DESC,id DESC LIMIT 1) log ON true
 WHERE i.id=$1 AND i.household_id=$2`, item, hh, actor).Scan(
		&s.LastAttemptAt, &s.LastReadAt, &s.LastChangedAt, &s.LastConfirmedAt, &s.LastResult, &s.LastSource,
		&s.SimulatedOccupied, &s.SimulatedUntil, &s.InProgress, &s.LastPollAt, &s.DeviceTemperatureAt, &temp, &hot)
	if errors.Is(err, pgx.ErrNoRows) {
		return s, &CommandError{"NOT_FOUND", "物品不存在"}
	}
	if err != nil {
		return s, err
	}
	if len(temp) > 0 && json.Unmarshal(temp, &s.DeviceTemperature) != nil {
		s.DeviceTemperature = nil
	}
	if len(hot) > 0 && json.Unmarshal(hot, &s.Overheated) != nil {
		s.Overheated = nil
	}
	if s.InProgress {
		s.LastResult = ""
	}
	if s.DeviceTemperature == nil {
		s.DeviceTemperatureAt = nil
	}
	switch s.LastResult {
	case "timeout":
		s.LastError = unknownResult
	case "failed":
		s.LastError = "设备不可用，请核对实际状态"
	case "rejected":
		s.LastError = "上次操作被拒绝，请核对权限和保护状态"
	}
	now := h.yields.Now()
	rows, err := h.pool.Query(ctx, `SELECT capability_key,CASE WHEN hold_until>now() THEN hold_until END,coalesce(hold_owner=$3,false),
    manual_at,baseline,i.room_hash
 FROM control_guard g JOIN item i ON i.id=g.item_id
 WHERE item_id=$1 AND i.household_id=$2 AND (hold_until>now() OR manual_at>$4) ORDER BY capability_key`, item, hh, actor, now.Add(-policy.DefaultYieldWindow))
	if err != nil {
		return s, err
	}
	var room pgtype.Text
	type pending struct {
		key   string
		input policy.YieldInput
	}
	var manual []pending
	for rows.Next() {
		var key string
		var holdAt, manualAt *time.Time
		var mine bool
		var raw []byte
		if err := rows.Scan(&key, &holdAt, &mine, &manualAt, &raw, &room); err != nil {
			rows.Close()
			return s, err
		}
		if holdAt != nil {
			s.Holds = append(s.Holds, Hold{CapabilityKey: key, Until: *holdAt, Mine: mine})
		}
		if manualAt != nil {
			input := policy.YieldInput{ManualAt: *manualAt, Now: now}
			input.HasBaseline = len(raw) > 0 && json.Unmarshal(raw, &input.Baseline) == nil
			manual = append(manual, pending{key, input})
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return s, err
	}
	if len(manual) > 0 {
		current, _ := readRoomEnvReadings(ctx, h.pool, room)
		for _, p := range manual {
			p.input.Current = current
			if policy.EvaluateYield(p.input).Suppressed {
				s.ManualOverrides = append(s.ManualOverrides, ManualOverride{CapabilityKey: p.key, Until: p.input.ManualAt.Add(policy.DefaultYieldWindow)})
			}
		}
	}
	return s, nil
}

func (h *Handler) UpdateSafety(ctx context.Context, actor, item uuid.UUID, c SafetyChange) error {
	if actor == uuid.Nil || store.Restricted(ctx) || !store.CanControlItem(ctx, item, c.CapabilityKey, true) {
		return ErrForbidden
	}
	if c.Minutes < 0 || c.Minutes > 720 || c.CapabilityKey == "" {
		return &CommandError{"VALIDATION_FAILED", "保护功能或时长无效，请选择 0–720 分钟"}
	}
	if h.authorize != nil && h.authorize(ctx, actor, item, c.CapabilityKey, true) != nil {
		return ErrForbidden
	}
	hh := store.HouseholdFrom(ctx)
	tx, err := h.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var admin, writable bool
	var kind, driver string
	err = tx.QueryRow(ctx, `SELECT a.role='admin',i.type_key,coalesce(t.driver,''),
   EXISTS(SELECT 1 FROM jsonb_array_elements(t.capabilities) AS c WHERE c->>'key'=$4 AND c->'writable'='true'::jsonb)
 FROM item i JOIN app_user a ON a.household_id=i.household_id AND a.id=$3 JOIN item_type t ON t.key=i.type_key
 WHERE i.id=$1 AND i.household_id=$2 FOR SHARE OF i,a`, item, hh, actor, c.CapabilityKey).Scan(&admin, &kind, &driver, &writable)
	if errors.Is(err, pgx.ErrNoRows) {
		return &CommandError{"NOT_FOUND", "物品不存在"}
	}
	if err != nil {
		return err
	}
	if highRiskType(kind) || c.CapabilityKey == "locked" {
		return ErrForbidden
	}
	pir := kind == "sensor_pir" && driver == "simulator" && c.CapabilityKey == "occupied"
	if pir && !admin {
		return ErrForbidden
	}
	if (pir && c.Minutes > 0 && c.SimulatedOccupied == nil) || (!pir && (!writable || c.SimulatedOccupied != nil)) {
		return &CommandError{"VALIDATION_FAILED", "设备不支持此操作"}
	}
	// The same row protects writes, holds and sampling. Never install a hold
	// with an ambiguous effect while the driver is already in flight.
	if _, err = tx.Exec(ctx, "INSERT INTO control_device(item_id) VALUES($1) ON CONFLICT DO NOTHING", item); err != nil {
		return err
	}
	var busy bool
	var now time.Time
	if err = tx.QueryRow(ctx, "SELECT lease_owner IS NOT NULL AND lease_until>clock_timestamp(),clock_timestamp() FROM control_device WHERE item_id=$1 FOR UPDATE", item).Scan(&busy, &now); err != nil {
		return err
	}
	if busy {
		return conflict("设备正在处理操作，请稍后重试")
	}
	var until pgtype.Timestamptz
	var owner pgtype.UUID
	if c.Minutes > 0 {
		until = pgTime(now.Add(time.Duration(c.Minutes) * time.Minute))
		owner = pgUUID(actor)
	}
	if pir {
		var occupied *bool
		if c.Minutes > 0 {
			occupied = c.SimulatedOccupied
		} else {
			// Mark the override as expired until Refresh supplies a new sample.
			until = pgTime(now)
		}
		if _, err = tx.Exec(ctx, "UPDATE control_device SET simulated_occupied=$2,simulated_until=$3 WHERE item_id=$1", item, occupied, until); err != nil {
			return err
		}
		if occupied == nil {
			return tx.Commit(ctx)
		}
		encoded, _ := json.Marshal(occupied)
		if err = writeObservation(ctx, tx, item, c.CapabilityKey, encoded, "device", now); err != nil {
			return err
		}
		if err = tx.Commit(ctx); err != nil {
			return err
		}
		if h.broadcaster != nil {
			h.broadcaster.Broadcast(StateMessage{HouseholdID: hh, ItemID: item, CapabilityKey: c.CapabilityKey, Value: *occupied, Source: "device", UpdatedAt: now})
		}
		return nil
	}
	tag, err := tx.Exec(ctx, `INSERT INTO control_guard(item_id,capability_key,hold_owner,hold_until,intent_at)
   VALUES($1,$2,$3,$4,$5)
   ON CONFLICT(item_id,capability_key) DO UPDATE SET hold_owner=excluded.hold_owner,hold_until=excluded.hold_until,intent_at=excluded.intent_at
   WHERE control_guard.hold_until IS NULL OR control_guard.hold_until<=$5 OR control_guard.hold_owner=$6 OR $7`,
		item, c.CapabilityKey, owner, until, now, actor, admin && c.Minutes == 0)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrForbidden
	}
	return tx.Commit(ctx)
}
