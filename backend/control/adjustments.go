package control

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

const adjustmentWait = 200 * time.Millisecond

var errDeviceBusy = conflict("设备正在处理另一项操作或绑定已变更，请先刷新")

// Only low-risk, direct simulator adjustments may wait. Never queue a
// switch, physical command, automation, multi-step scene or confirmation.
func canWaitForAdjustment(c Command, d commandItem) bool {
	if c.Source != "manual" || c.RunID != uuid.Nil || c.BeforeDispatch != nil || c.SimulatorOnly || d.driver != "simulator" ||
		highRiskType(d.typeKey) || d.capability.Type != "number" {
		return false
	}
	switch c.CapabilityKey {
	case "brightness", "color_temp", "volume":
		return true
	}
	return false
}

// command_log_latest_item supports this bounded scan. A live lease is
// checked separately, even if an older device call exceeds this window.
// Use the original database time and break ties with the receipt sequence.
const earlierAdjustments = `SELECT 1 FROM command_log q
 WHERE q.item_id=$1 AND q.household_id=$2
 AND q.created_at >= $3::timestamptz-interval '1 second'
 AND (q.created_at,q.id)<($3::timestamptz,$4::bigint)
 AND q.completed_at IS NULL AND q.receipt_deadline>clock_timestamp()`

func (h *Handler) waitForAdjustment(ctx context.Context, c Command, d commandItem, leaseMS int64, t *dispatchTicket) error {
	waitCtx, cancel := context.WithTimeout(ctx, adjustmentWait)
	defer cancel()
	err := h.awaitTurn(waitCtx, c, d, leaseMS, t)
	if err == nil && waitCtx.Err() == nil {
		return nil
	}

	// This request already has a committed receipt. Close it even after a
	// disconnect, otherwise an old request ID could appear to still be running.
	var ce *CommandError
	switch {
	case ctx.Err() != nil:
		ce = &CommandError{"CONFLICT", "请求已取消，未下发"}
	case waitCtx.Err() != nil:
		ce = &CommandError{"CONFLICT", "设备调节等待超时，请刷新并重新确认"}
	case !errors.As(err, &ce):
		ce = &CommandError{"DEVICE_UNAVAILABLE", "暂时无法核实设备占用，请刷新后重新确认"}
	}
	finishCtx, stop := context.WithTimeout(context.WithoutCancel(ctx), finishTimeout)
	defer stop()
	if err := h.finish(finishCtx, c, *t, dispatchOutcome{status: "rejected", failure: ce}); err != nil {
		return &CommandError{"DEVICE_TIMEOUT", unknownResult}
	}
	return ce
}

func (h *Handler) awaitTurn(ctx context.Context, c Command, d commandItem, leaseMS int64, t *dispatchTicket) error {
	hh := store.HouseholdFrom(ctx)
	for pause := 4 * time.Millisecond; ; pause = min(pause*2, 16*time.Millisecond) {
		var busy, unchanged bool
		var ahead int
		err := h.pool.QueryRow(ctx, `SELECT
     EXISTS(SELECT 1 FROM control_device WHERE item_id=$1 AND lease_owner IS NOT NULL AND lease_until>clock_timestamp()),
     EXISTS(SELECT 1 FROM item WHERE id=$1 AND household_id=$2 AND updated_at=$5),
     (SELECT count(*) FROM (`+earlierAdjustments+` LIMIT 4) AS earlier)`,
			c.ItemID, hh, t.intentAt, t.receiptID, d.updatedAt).Scan(&busy, &unchanged, &ahead)
		if err != nil {
			return err
		}
		if !unchanged {
			return conflict("设备、占用或场景已变化，请刷新并重新确认")
		}
		if ahead >= 4 {
			return conflict("设备调节队列已满，请稍后刷新并重新确认")
		}
		if !busy && ahead == 0 {
			if err := h.retryAdjustment(ctx, c, d, leaseMS, t); err != errDeviceBusy {
				return err
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(pause):
		}
	}
}

// The read above is only a scheduling hint. Claim the lease atomically and
// repeat version, protection, cooldown and intent checks. The caller still
// uses the original session/activation and final dispatch gate.
func (h *Handler) retryAdjustment(ctx context.Context, c Command, d commandItem, leaseMS int64, t *dispatchTicket) error {
	tx, err := h.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var pending bool
	err = tx.QueryRow(ctx, `SELECT true FROM command_log
   WHERE id=$1 AND request_id=$2 AND household_id=$3 AND completed_at IS NULL
   AND receipt_deadline>clock_timestamp() FOR UPDATE`, t.receiptID, c.RequestID, store.HouseholdFrom(ctx)).Scan(&pending)
	if errors.Is(err, pgx.ErrNoRows) {
		return conflict("请求已失效，请刷新并重新确认")
	}
	if err != nil {
		return err
	}
	if err = h.permit(ctx, tx, c, d, leaseMS, t); err != nil {
		return err
	}
	return tx.Commit(ctx)
}
