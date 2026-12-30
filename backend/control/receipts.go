package control

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/policy"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

const finishTimeout = 5 * time.Second
const unknownResult = "设备执行结果待核实，请先刷新设备状态并核对操作记录"

var errDuplicate = errors.New("receipt already exists")

type dispatchTicket struct {
	owner         uuid.UUID
	receiptID     int64
	adjustment    bool
	itemUpdatedAt time.Time
	intentAt      time.Time
	manualLaunch  bool
	manualAt      time.Time
	baseline      policy.EnvReadings
	hasBaseline   bool
}

type dispatchOutcome struct {
	status, source string
	value          any
	completedAt    time.Time
	failure        *CommandError
}

func classifyDispatch(c Command, v any, err error) dispatchOutcome {
	o := dispatchOutcome{status: "ok", source: c.Source, value: v, completedAt: time.Now()}
	if err == nil {
		if reported, ok := v.(device.ReportedValue); ok {
			o.value = reported.Value
			o.source = "device"
		}
		if o.value != nil {
			return o
		}
		err = device.ErrTimeout
	}
	o.value = nil
	var bad *device.ValidationError
	switch {
	case errors.As(err, &bad):
		o.status = "rejected"
		o.failure = &CommandError{"VALIDATION_FAILED", bad.Message}
	case errors.Is(err, device.ErrTimeout) || errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled):
		o.status = "timeout"
		o.failure = &CommandError{"DEVICE_TIMEOUT", unknownResult}
	default:
		o.status = "failed"
		o.failure = &CommandError{"DEVICE_UNAVAILABLE", "设备不可用"}
	}
	return o
}

// Admission has no side effects outside the database. A unique receipt wins
// before any physical I/O. If the process dies after commit, a client can see
// an uncertain result but cannot accidentally repeat the same operation.
func (h *Handler) reserve(ctx context.Context, c Command, d commandItem, target []byte) (dispatchTicket, error) {
	ticket := dispatchTicket{owner: uuid.New(), itemUpdatedAt: d.updatedAt, adjustment: canWaitForAdjustment(c, d)}
	hh := store.HouseholdFrom(ctx)
	tx, err := h.pool.Begin(ctx)
	if err != nil {
		return ticket, err
	}
	defer tx.Rollback(ctx)
	var runID pgtype.UUID
	if c.RunID != uuid.Nil {
		runID = pgUUID(c.RunID)
	}
	duration := (gateTimeout + h.timeout + finishTimeout + time.Second).Milliseconds()
	err = tx.QueryRow(ctx, `INSERT INTO command_log
   (request_id,household_id,item_id,capability_key,target,status,source,created_by,error,error_code,receipt_deadline,run_id)
 VALUES($1,$2,$3,$4,$5,'timeout',$6,$7,$8,'DEVICE_TIMEOUT',now()+$9*interval '1 millisecond',$10)
 ON CONFLICT (request_id) DO NOTHING RETURNING created_at,id`,
		c.RequestID, hh, c.ItemID, c.CapabilityKey, target, c.Source, c.CreatedBy, unknownResult, duration, runID).Scan(&ticket.intentAt, &ticket.receiptID)
	if errors.Is(err, pgx.ErrNoRows) {
		return ticket, errDuplicate
	}
	if err != nil {
		return ticket, err
	}
	// Roll back the occupancy without losing the rejection record.
	if _, err = tx.Exec(ctx, "SAVEPOINT before_lease"); err != nil {
		return ticket, err
	}
	err = h.permit(ctx, tx, c, d, duration, &ticket)
	if err != nil {
		var ce *CommandError
		if !errors.As(err, &ce) {
			return ticket, err
		}
		if _, e := tx.Exec(ctx, "ROLLBACK TO SAVEPOINT before_lease"); e != nil {
			return ticket, e
		}
		if err == errDeviceBusy && ticket.adjustment {
			// Keep the original intent and unique request ID visible to every
			// replica. Release this transaction before waiting for a turn.
			if e := tx.Commit(ctx); e != nil {
				return ticket, e
			}
			err = h.waitForAdjustment(ctx, c, d, duration, &ticket)
			return ticket, err
		}
		if e := closeReceipt(ctx, tx, c, dispatchOutcome{status: "rejected", failure: ce}, nil); e != nil {
			return ticket, e
		}
	}
	if e := tx.Commit(ctx); e != nil {
		return ticket, e
	}
	return ticket, err
}

func closeReceipt(ctx context.Context, tx pgx.Tx, c Command, o dispatchOutcome, applied []byte) error {
	var msg, code pgtype.Text
	if o.failure != nil {
		msg = pgText(o.failure.Message)
		code = pgText(o.failure.Code)
	}
	tag, err := tx.Exec(ctx, `UPDATE command_log SET status=$3,error=$4,error_code=$5,applied_value=$6,
 completed_at=clock_timestamp(),receipt_deadline=NULL,
 duration_ms=GREATEST(0, floor(extract(epoch FROM clock_timestamp()-created_at)*1000))::int
 WHERE household_id=$1 AND request_id=$2 AND completed_at IS NULL`,
		store.HouseholdFrom(ctx), c.RequestID, o.status, msg, code, applied)
	if err == nil && tag.RowsAffected() != 1 {
		return errors.New("command receipt no longer owned")
	}
	return err
}

// Replay never consults the current device state. A later command may already
// have changed it. No prior actor, household or intent is disclosed on mismatch.
func (h *Handler) replay(ctx context.Context, c Command, target []byte) (CommandResult, error) {
	var applied []byte
	var status, code, msg string
	var pending bool
	var runID pgtype.UUID
	if c.RunID != uuid.Nil {
		runID = pgUUID(c.RunID)
	}
	for backoff := 10 * time.Millisecond; ; backoff = min(backoff*2, 200*time.Millisecond) {
		err := h.pool.QueryRow(ctx, `SELECT status,coalesce(error_code,''),coalesce(error,''),applied_value,
   (completed_at IS NULL AND coalesce(receipt_deadline>clock_timestamp(),false))
   FROM command_log WHERE request_id=$1 AND household_id=$2 AND item_id=$3 AND capability_key=$4
     AND created_by=$5 AND target=$6::jsonb AND source=$7 AND run_id IS NOT DISTINCT FROM $8`,
			c.RequestID, store.HouseholdFrom(ctx), c.ItemID, c.CapabilityKey, c.CreatedBy, target, c.Source, runID).
			Scan(&status, &code, &msg, &applied, &pending)
		if errors.Is(err, pgx.ErrNoRows) {
			return CommandResult{}, &CommandError{"CONFLICT", "请求号已被使用，请核对原操作"}
		}
		if err != nil {
			return CommandResult{}, err
		}
		if !pending {
			break
		}
		select {
		case <-ctx.Done():
			return CommandResult{}, ctx.Err()
		case <-time.After(backoff):
		}
	}
	if status != "ok" {
		if code == "" {
			code = statusErrorCode(status)
		}
		return CommandResult{}, &CommandError{code, msg}
	}
	if len(applied) == 0 {
		return CommandResult{}, &CommandError{"DEVICE_TIMEOUT", unknownResult}
	}
	var value any
	if err := json.Unmarshal(applied, &value); err != nil {
		return CommandResult{}, err
	}
	return CommandResult{RequestID: c.RequestID, Status: status, Value: value}, nil
}

func (h *Handler) finish(ctx context.Context, c Command, t dispatchTicket, o dispatchOutcome) error {
	tx, err := h.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	hh := store.HouseholdFrom(ctx)
	// A pre-dispatch rejection has no device result to apply. Close its own
	// receipt even if the target moved or a new owner took an expired lease.
	if o.status == "rejected" && o.failure != nil {
		// A cancelled retry may still be committing its lease. Wait for its
		// receipt lock first, then use a separate READ COMMITTED statement
		// so the release sees that lease and only clears our own ticket.
		if err = closeReceipt(ctx, tx, c, o, nil); err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, `UPDATE control_device d SET lease_owner=NULL,lease_until=NULL
 FROM item i WHERE i.id=$1 AND i.household_id=$2 AND d.item_id=i.id AND d.lease_owner=$3`, c.ItemID, hh, t.owner); err != nil {
			return err
		}
		return tx.Commit(ctx)
	}
	// An expired owner cannot overwrite a newer poll or a replacement binding.
	tag, err := tx.Exec(ctx, `UPDATE control_device d SET lease_owner=NULL,lease_until=NULL
 FROM item i WHERE i.id=$1 AND i.household_id=$2 AND i.updated_at=$3
    AND d.item_id=i.id AND d.lease_owner=$4`, c.ItemID, hh, t.itemUpdatedAt, t.owner)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return errors.New("device claim lost")
	}
	var applied []byte
	if o.failure == nil {
		applied, err = json.Marshal(o.value)
		if err != nil {
			return err
		}
		if err = writeObservation(ctx, tx, c.ItemID, c.CapabilityKey, applied, o.source, o.completedAt); err != nil {
			return err
		}
		var baseline []byte
		if t.hasBaseline {
			baseline, err = json.Marshal(t.baseline)
			if err != nil {
				return err
			}
		}
		var owner pgtype.UUID
		var manual pgtype.Timestamptz
		if c.Source == "manual" {
			manual = pgTime(t.manualAt)
			owner = pgUUID(c.CreatedBy)
		}
		if _, err = tx.Exec(ctx, `INSERT INTO control_guard(item_id,capability_key,intent_at,manual_owner,manual_at,baseline)
    VALUES($1,$2,$3,$4,$5,$6)
    ON CONFLICT(item_id,capability_key) DO UPDATE SET intent_at=excluded.intent_at,
      manual_owner=excluded.manual_owner,manual_at=excluded.manual_at,baseline=excluded.baseline`,
			c.ItemID, c.CapabilityKey, t.intentAt, owner, manual, baseline); err != nil {
			return err
		}
	}
	if err = closeReceipt(ctx, tx, c, o, applied); err != nil {
		return err
	}
	if err = tx.Commit(ctx); err != nil {
		return err
	}
	if o.failure == nil && h.yields != nil {
		if c.Source == "manual" {
			h.yields.RecordManual(c.ItemID, c.CapabilityKey, t.baseline, t.hasBaseline, t.manualAt)
		} else {
			h.yields.Clear(c.ItemID, c.CapabilityKey)
		}
	}
	return nil
}

// Call only with a valid device claim in a short transaction. History represents
// changes, not button clicks. Actions are independently retained in command_log.
func writeObservation(ctx context.Context, tx pgx.Tx, itemID uuid.UUID, key string, encoded []byte, source string, at time.Time) error {
	var changed bool
	err := tx.QueryRow(ctx, `SELECT NOT EXISTS(SELECT 1 FROM capability_state WHERE item_id=$1 AND capability_key=$2 AND value=$3::jsonb)`, itemID, key, encoded).Scan(&changed)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO capability_state(item_id,capability_key,value,source,updated_at)
 VALUES($1,$2,$3,$4,$5)
 ON CONFLICT (item_id,capability_key) DO UPDATE SET value=excluded.value, source=excluded.source, updated_at=excluded.updated_at`,
		itemID, key, encoded, source, at)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE control_device SET
  last_changed_at=CASE WHEN $2 THEN $3 ELSE last_changed_at END,
  last_read_at=CASE WHEN $4 THEN $3 ELSE last_read_at END,
  last_off_at=CASE WHEN $5 THEN $3 ELSE last_off_at END WHERE item_id=$1`,
		itemID, changed, at, source == "device", changed && key == "on" && string(encoded) == "false")
	if err != nil || !changed {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO state_history(item_id,capability_key,value,source,recorded_at) VALUES($1,$2,$3,$4,$5)`, itemID, key, encoded, source, at)
	return err
}
