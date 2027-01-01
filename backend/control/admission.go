package control

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/policy"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

func conflict(message string) error { return &CommandError{"CONFLICT", message} }

// GuardConflict preserves the admission decision for the scheduler. It still
// unwraps to the normal public CONFLICT. Never infer permission from text.
type GuardConflict struct {
	*CommandError
	OwnManualAt  *time.Time
	ExplicitHold bool
}

func (e *GuardConflict) Unwrap() error { return e.CommandError }

func highRiskType(key string) bool { return key == "smart_lock" || key == "smart_plug" }

// permit holds only metadata locks. It never contacts a physical device.
// A concurrent writer for a different item still proceeds independently.
func (h *Handler) permit(ctx context.Context, tx pgx.Tx, c Command, d commandItem, leaseMS int64, t *dispatchTicket) error {
	if msg, code, ok := validateValue(c.Value, &d.capability); !ok {
		return &CommandError{code, msg}
	}
	if (c.Source != "manual" || h.authorize == nil) && (highRiskType(d.typeKey) || c.CapabilityKey == "locked") {
		return ErrForbidden
	}
	if err := verifyPhysicalBinding(ctx, tx, c, d); err != nil {
		return err
	}
	if c.DepartureRoom != "" {
		if c.ExpectedUpdatedAt == nil || c.Source != "automation" || !c.SimulatorOnly || c.RunID != uuid.Nil || c.CapabilityKey != "on" || c.Value != false {
			return ErrForbidden
		}
		switch d.typeKey {
		case "ceiling_light", "lamp", "desk_lamp", "light_strip":
		default:
			return ErrForbidden
		}
		if !d.roomHash.Valid || d.roomHash.String != c.DepartureRoom {
			return conflict("离家灯光的房间已变化，请重新核对")
		}
		var matches bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM item i
            JOIN room_name rn ON rn.household_id=i.household_id AND rn.polygon_hash=i.room_hash
            JOIN capability_state s ON s.item_id=i.id AND s.capability_key='on'
            WHERE i.id=$1 AND i.household_id=$2 AND i.room_hash=$3 AND COALESCE(i.status,'normal')='normal'
            AND s.updated_at=$4 AND s.value='true'::jsonb)`, c.ItemID, store.HouseholdFrom(ctx), c.DepartureRoom, *c.ExpectedUpdatedAt).Scan(&matches); err != nil {
			return err
		}
		if !matches {
			return conflict("离家灯光或房间已变化，请重新核对")
		}
	}
	if c.SimulatorOnly {
		var virtual bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM item i JOIN item_type t ON i.type_key=t.key
			WHERE i.id=$1 AND i.household_id=$2 AND i.type_key=$3 AND t.driver='simulator'
			AND NOT(i.attrs ? 'binding') AND i.updated_at=$4)`, c.ItemID, store.HouseholdFrom(ctx), d.typeKey, d.updatedAt).Scan(&virtual); err != nil {
			return err
		}
		if !virtual || d.driver != "simulator" {
			return ErrForbidden
		}
	}
	hh := store.HouseholdFrom(ctx)
	if c.RunID != uuid.Nil {
		err := tx.QueryRow(ctx, `SELECT started_at,source='manual' FROM run WHERE id=$1 AND household_id=$2
   AND triggered_by=$3 AND status='running' AND (deadline_at IS NULL OR deadline_at>clock_timestamp())`, c.RunID, hh, c.CreatedBy).Scan(&t.intentAt, &t.manualLaunch)
		if errors.Is(err, pgx.ErrNoRows) {
			return conflict("场景已经取消或超时")
		}
		if err != nil {
			return err
		}
	}
	var offAt pgtype.Timestamptz
	err := tx.QueryRow(ctx, `INSERT INTO control_device(item_id,lease_owner,lease_until,last_attempt_at)
 SELECT i.id,$5,clock_timestamp()+$6*interval '1 millisecond',clock_timestamp()
 FROM item i WHERE i.id=$1 AND i.household_id=$2 AND i.updated_at=$7
 AND (NOT $8::boolean OR NOT EXISTS (`+earlierAdjustments+`))
 ON CONFLICT(item_id) DO UPDATE SET lease_owner=excluded.lease_owner,
  lease_until=excluded.lease_until,last_attempt_at=excluded.last_attempt_at
 WHERE control_device.lease_owner IS NULL OR control_device.lease_until<clock_timestamp()
 RETURNING last_off_at`, c.ItemID, hh, t.intentAt, t.receiptID, t.owner, leaseMS, d.updatedAt, t.adjustment).Scan(&offAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return errDeviceBusy
	}
	if err != nil {
		return err
	}
	if c.ExpectedUpdatedAt != nil || c.ExpectUnreported {
		var current bool
		if err := tx.QueryRow(ctx, `SELECT CASE WHEN $4 THEN NOT EXISTS(SELECT 1 FROM capability_state WHERE item_id=$1 AND capability_key=$2) ELSE EXISTS(SELECT 1 FROM capability_state WHERE item_id=$1 AND capability_key=$2 AND updated_at=$3) END`, c.ItemID, c.CapabilityKey, c.ExpectedUpdatedAt, c.ExpectUnreported).Scan(&current); err != nil {
			return err
		}
		if !current {
			return conflict("设备状态已变化，请刷新并重新确认")
		}
	}
	if c.CapabilityKey == "on" && c.Value == true {
		if err := checkStart(ctx, tx, c.ItemID, d, offAt); err != nil {
			return err
		}
	}
	if c.CapabilityKey == "volume" || d.typeKey == "smart_tv" && c.CapabilityKey == "on" && c.Value == true {
		if err := checkQuiet(ctx, tx, c); err != nil {
			return err
		}
	}
	if err := h.checkGuard(ctx, tx, c, t); err != nil {
		return err
	}
	if c.Source == "manual" {
		t.manualAt = h.yields.Now()
		t.baseline, t.hasBaseline = readRoomEnvReadings(ctx, tx, d.roomHash)
	}
	return nil
}

func (h *Handler) checkGuard(ctx context.Context, tx pgx.Tx, c Command, t *dispatchTicket) error {
	var last, manual, until pgtype.Timestamptz
	var owner, holder pgtype.UUID
	var raw []byte
	var now time.Time
	err := tx.QueryRow(ctx, `SELECT g.intent_at,g.manual_at,g.manual_owner,g.baseline,g.hold_until,g.hold_owner,clock_timestamp()
 FROM control_guard g WHERE item_id=$1 AND capability_key=$2 FOR UPDATE`, c.ItemID, c.CapabilityKey).
		Scan(&last, &manual, &owner, &raw, &until, &holder, &now)
	if c.ExpectedManualAt != nil && (errors.Is(err, pgx.ErrNoRows) || err == nil &&
		(!c.UserConfirmedAI || owner != pgUUID(c.CreatedBy) || !manual.Valid || !manual.Time.Equal(*c.ExpectedManualAt))) {
		return conflict("手动接管状态已变化，请重新核对")
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if until.Valid && until.Time.After(now) && (c.Source == "automation" || holder != pgUUID(c.CreatedBy)) {
		rem := math.Ceil(until.Time.Sub(now).Minutes())
		if rem < 1 {
			rem = 1
		}
		return &GuardConflict{ExplicitHold: true, CommandError: &CommandError{"CONFLICT", fmt.Sprintf("设备正在使用，保护期至 %s（剩余约 %.0f 分钟，请等待保护期结束或在设备详情解除占用保护）", until.Time.Format(time.RFC3339), rem)}}
	}
	// An uncommitted request may have been invisible to the queue scan.
	// The guard stores no sequence number: a tie with a finished adjustment
	// is ambiguous. Scene steps intentionally share their run's timestamp.
	if last.Valid && (last.Time.After(t.intentAt) || t.adjustment && last.Time.Equal(t.intentAt)) {
		return conflict("设备已有较新的操作，旧请求已跳过")
	}
	if c.Source != "automation" {
		return nil
	}
	if until.Valid && until.Time.After(t.intentAt) {
		return conflict("场景启动时设备正受保护，已跳过旧操作")
	}
	if !manual.Valid {
		return nil
	}
	// A manual scene launch or user-confirmed AI command may take over only
	// this actor's *own* earlier passive hold. Other members' manual takeover
	// and deliberately scheduled holds always take priority.
	if (t.manualLaunch || c.UserConfirmedAI) && owner == pgUUID(c.CreatedBy) {
		return nil
	}
	var base policy.EnvReadings
	has := len(raw) > 0 && json.Unmarshal(raw, &base) == nil
	var current policy.EnvReadings
	if has {
		var room pgtype.Text
		if err := tx.QueryRow(ctx, "SELECT room_hash FROM item WHERE id=$1 AND household_id=$2", c.ItemID, store.HouseholdFrom(ctx)).Scan(&room); err != nil {
			return err
		}
		current, _ = readRoomEnvReadings(ctx, tx, room)
	}
	decision := policy.EvaluateYield(policy.YieldInput{ManualAt: manual.Time, Now: h.yields.Now(), HasBaseline: has, Baseline: base, Current: current})
	if decision.Suppressed {
		if c.UserConfirmedAI && owner.Valid && owner != pgUUID(c.CreatedBy) {
			return conflict("其他家庭成员" + decision.Reason + "；可等待保护窗口结束或在设备面板手动操作")
		}
		rejection := &GuardConflict{CommandError: &CommandError{"CONFLICT", decision.Reason}}
		if owner == pgUUID(c.CreatedBy) {
			rejection.OwnManualAt = &manual.Time
		}
		return rejection
	}
	return nil
}

type deviceLimits struct {
	MinSwitchSeconds     *int     `json:"minSwitchSeconds"`
	MaxDeviceTemperature *float64 `json:"maxDeviceTemperature"`
}

func checkStart(ctx context.Context, tx pgx.Tx, item uuid.UUID, d commandItem, offAt pgtype.Timestamptz) error {
	var limits deviceLimits
	if json.Unmarshal(d.attrs, &limits) != nil {
		return &CommandError{"VALIDATION_FAILED", "无法读取设备保护设置"}
	}
	minSecs := 0
	if d.driver != "simulator" {
		// Physical drivers reject immediate off/on bounces. A model-specific
		// minimum or a compressor interval can only increase this floor.
		minSecs = 1
	}
	if d.typeKey == "ac" && d.driver != "simulator" {
		minSecs = int(policy.DefaultMinSwitchInterval / time.Second)
	}
	if limits.MinSwitchSeconds != nil {
		if *limits.MinSwitchSeconds < 0 || *limits.MinSwitchSeconds > 86400 {
			return &CommandError{"VALIDATION_FAILED", "设备保护间隔超出范围"}
		}
		minSecs = max(minSecs, *limits.MinSwitchSeconds)
	}
	if minSecs > 0 && offAt.Valid {
		remaining := time.Until(offAt.Time.Add(time.Duration(minSecs) * time.Second))
		if remaining > 0 {
			return conflict(fmt.Sprintf("设备处于启停保护中，请等待 %.0f 秒", math.Ceil(remaining.Seconds())))
		}
	}
	// A fixture color_temp, ambient temperature, or target setting is never
	// considered evidence that the hardware itself is safe to start.
	var hot bool
	var temp []byte
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM capability_state WHERE item_id=$1 AND capability_key='overheated' AND value='true'::jsonb AND source='device'),
 (SELECT value FROM capability_state WHERE item_id=$1 AND capability_key='device_temperature' AND source='device' AND updated_at BETWEEN now()-interval '60 seconds' AND now()+interval '2 seconds')`, item).Scan(&hot, &temp); err != nil {
		return err
	}
	if hot {
		return conflict("设备上报过温，请先检查设备")
	}
	if limits.MaxDeviceTemperature != nil {
		var value *float64
		if json.Unmarshal(temp, &value) != nil || value == nil {
			return conflict("机身温度读数缺失或过期，暂不启动")
		}
		if *value >= *limits.MaxDeviceTemperature {
			return conflict("机身温度达到已配置的上限，暂不启动")
		}
	}
	return nil
}
