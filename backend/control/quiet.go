package control

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
	"github.com/jackc/pgx/v5"
)

// Quiet hours use the home's real local clock. A test simulation or the
// browser's time zone must not alter the boundary.
func quietAt(local time.Time, start, end string) bool {
	if start == "" && end == "" {
		return false
	}
	for _, clock := range []string{start, end} {
		parsed, err := time.Parse("15:04", clock)
		if err != nil || parsed.Format("15:04") != clock {
			return true
		}
	}
	now := local.Format("15:04")
	if start < end {
		return now >= start && now < end
	}
	return now >= start || now < end
}

func checkQuiet(ctx context.Context, tx pgx.Tx, c Command) error {
	if c.CapabilityKey == "volume" && c.Value == float64(0) {
		return nil
	}
	var start, end, zone string
	var cap int
	var now time.Time
	var raw []byte
	if err := tx.QueryRow(ctx, `SELECT h.quiet_start,h.quiet_end,h.quiet_volume,h.time_zone,clock_timestamp(),
  (SELECT s.value FROM capability_state s WHERE s.item_id=$2 AND s.capability_key='volume')
  FROM household h WHERE h.id=$1`, store.HouseholdFrom(ctx), c.ItemID).Scan(&start, &end, &cap, &zone, &now, &raw); err != nil {
		return err
	}
	if start == "" && end == "" {
		return nil
	}
	loc, err := time.LoadLocation(zone)
	if err == nil && !quietAt(now.In(loc), start, end) {
		return nil
	}
	var current *float64
	if json.Unmarshal(raw, &current) != nil {
		current = nil
	}
	limit := float64(cap)
	if c.CapabilityKey == "volume" {
		requested, ok := c.Value.(float64)
		if ok && (requested <= limit || current != nil && requested < *current) {
			return nil
		}
	} else if current != nil && *current <= limit {
		return nil
	}
	return conflict(fmt.Sprintf("家庭安静时段 %s–%s，请先将音量降至 %d%% 或静音", start, end, cap))
}
