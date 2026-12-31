package control

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

const gateTimeout = 2 * time.Second

// The same expression is used when capturing a scene, loading the adapter's
// binding and checking the target just before I/O. Persist only a digest.
// Include the actual metadata so even a change without an updated_at bump
// (e.g. a data import) invalidates an earlier decision.
const targetDigest = `encode(sha256(convert_to(jsonb_build_array(
    i.type_key,t.driver,t.capabilities_version,i.name,i.room_hash,
    (SELECT rn.name FROM room_name rn WHERE rn.household_id=i.household_id AND rn.polygon_hash=i.room_hash),
    i.attrs,extract(epoch FROM i.updated_at))::text,'UTF8')), 'hex')`

// The admission transaction may have waited for a database lock. Recheck
// session grants and any caller-specific consent after commit, then validate
// the device claim, scene and state together in one fresh database snapshot.
// No transaction or pooled connection is held while executing the adapter.
func (h *Handler) checkDispatch(ctx context.Context, c Command, d commandItem, claim dispatchTicket) *CommandError {
	ctx, cancel := context.WithTimeout(ctx, gateTimeout)
	defer cancel()
	if ctx.Err() != nil {
		return &CommandError{"CONFLICT", "请求已取消，未下发"}
	}
	if c.BeforeDispatch != nil {
		if err := c.BeforeDispatch(ctx); err != nil {
			var ce *CommandError
			if errors.As(err, &ce) {
				return ce
			}
			return ErrForbidden
		}
	}
	if !store.CanControlItem(ctx, c.ItemID, c.CapabilityKey, c.Value) ||
		h.authorize != nil && h.authorize(ctx, c.CreatedBy, c.ItemID, c.CapabilityKey, c.Value) != nil {
		return ErrForbidden
	}
	var runID pgtype.UUID
	if c.RunID != uuid.Nil {
		runID = pgUUID(c.RunID)
	}
	var valid bool
	err := h.pool.QueryRow(ctx, `SELECT EXISTS(
      SELECT 1 FROM control_device lease
        JOIN item i ON i.id=lease.item_id JOIN item_type t ON t.key=i.type_key
        JOIN app_user a ON a.id=$4 AND a.household_id=i.household_id
      WHERE i.id=$1 AND i.household_id=$2 AND lease.lease_owner=$3
        AND lease.lease_until>clock_timestamp()+$5*interval '1 millisecond'
        AND `+targetDigest+`=$6
        AND ($7::uuid IS NULL OR EXISTS(
          SELECT 1 FROM run r WHERE r.id=$7 AND r.household_id=i.household_id AND r.triggered_by=a.id
            AND r.status='running' AND (r.deadline_at IS NULL OR r.deadline_at>clock_timestamp())
            AND r.definition_snapshot->'_controlTargets'->>(i.id::text)=$6
          FOR SHARE OF r NOWAIT))
        AND (NOT $10::boolean OR NOT EXISTS(
          SELECT 1 FROM capability_state s WHERE s.item_id=i.id AND s.capability_key=$9))
        AND ($8::timestamptz IS NULL OR EXISTS(
          SELECT 1 FROM capability_state s WHERE s.item_id=i.id AND s.capability_key=$9 AND s.updated_at=$8))
    )`, c.ItemID, store.HouseholdFrom(ctx), claim.owner, c.CreatedBy, (h.timeout + finishTimeout).Milliseconds(),
		d.stamp, runID, c.ExpectedUpdatedAt, c.CapabilityKey, c.ExpectUnreported).Scan(&valid)
	if ctx.Err() != nil || err != nil {
		return &CommandError{"CONFLICT", "无法复核设备或场景，未下发"}
	}
	if !valid {
		return &CommandError{"CONFLICT", "设备、占用或场景已变化，请刷新并重新确认"}
	}
	return nil
}
