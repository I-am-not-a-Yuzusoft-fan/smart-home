package main

import (
	"context"
	"encoding/json"
	"errors"
	"time"
)

type faultSummary struct {
	Attempts           int `json:"attempts"`
	SuccessfulChanges  int `json:"successfulChanges"`
	FailedNoWrites     int `json:"failedNoWrites"`
	ReplaysNoWrites    int `json:"replaysNoWrites"`
	UniqueReceipts     int `json:"uniqueReceipts"`
	ConcurrentRejected int `json:"sameIdUnavailableResponses"`
	MarkerFailures     int `json:"unavailableMarkerWrites"`
}

// A timeout may have changed the device and is never counted as an injected
// simulator failure. Unrelated 503s are unexpected even in this mode.
func unavailable(r response) bool {
	var problem struct{ Error struct{ Code string } }
	return r.status == 503 && json.Unmarshal(r.body, &problem) == nil && problem.Error.Code == "DEVICE_UNAVAILABLE"
}

type evidence struct {
	value   int
	version time.Time
	count   int
}

func (s *scenario) evidence(ctx context.Context, h *household, server int, id string) (evidence, error) {
	var out evidence
	r := s.client.do(ctx, server, h.cookie, endpoint(id, "states"), nil)
	var states []struct {
		state
		UpdatedAt time.Time
	}
	if r.status != 200 || json.Unmarshal(r.body, &states) != nil {
		return out, failure("fault-check state", r.status)
	}
	for _, v := range states {
		if v.ID != id {
			return out, errors.New("foreign state during fault checks")
		}
		if v.Capability == "brightness" {
			if json.Unmarshal(v.Value, &out.value) != nil {
				return out, errors.New("invalid brightness")
			}
			out.version = v.UpdatedAt
		}
	}
	if out.version.IsZero() {
		return out, errors.New("missing brightness timestamp")
	}
	r = s.client.do(ctx, server, h.cookie, endpoint(id, "history?limit=100"), nil)
	var history []state
	if r.status != 200 || json.Unmarshal(r.body, &history) != nil {
		return out, failure("fault-check history", r.status)
	}
	for _, v := range history {
		if v.ID != id {
			return out, errors.New("foreign change during fault checks")
		}
		if v.Capability == "brightness" {
			out.count++
		}
	}
	return out, nil
}

// Keep these sequential assertions outside timed traffic. Every request changes
// to a previously unused level; one reply can be checked before another write.
func (s *scenario) verifyFaults(ctx context.Context, h *household) error {
	id := h.lamps[6]
	stats := s.result.Faults
	expected := make(map[string]string)
	before, err := s.evidence(ctx, h, 0, id)
	if err != nil {
		return err
	}
	successes := 0
	const attempts = 30
	for n := range attempts {
		cmd := brightness(2 + n)
		if cmd.Value == before.value {
			return errors.New("test fixture did not start at the default brightness")
		}
		server := n % 2
		r := s.client.do(ctx, server, h.cookie, endpoint(id, "commands"), cmd)
		stats.Attempts++
		after, err := s.evidence(ctx, h, 1-server, id)
		if err != nil {
			return err
		}
		ok := confirmed(r, cmd)
		switch {
		case ok:
			if after.value != cmd.Value || !after.version.After(before.version) || after.count != before.count+1 {
				return errors.New("successful operation must change state and history once")
			}
			stats.SuccessfulChanges++
			successes++
			expected[cmd.RequestID] = "ok"
		case unavailable(r):
			if after != before {
				return errors.New("failed operation changed state, timestamp or history")
			}
			stats.FailedNoWrites++
			expected[cmd.RequestID] = "failed"
		default:
			return failure("unrecognized fault response", r.status)
		}
		replay := s.client.do(ctx, 1-server, h.cookie, endpoint(id, "commands"), cmd)
		if ok && !confirmed(replay, cmd) || !ok && !unavailable(replay) {
			return failure("inconsistent fault replay", replay.status)
		}
		final, err := s.evidence(ctx, h, server, id)
		if err != nil {
			return err
		}
		if final != after {
			return errors.New("replay changed the confirmed state, timestamp or history")
		}
		stats.ReplaysNoWrites++
		before = final
	}
	if successes == 0 || successes == attempts {
		return errors.New("failure verification requires a mix of successful and unavailable replies")
	}
	r := s.client.do(ctx, 1, h.cookie, "/api/command-logs?limit=200", nil)
	var logs []struct{ RequestID, ItemID, Status string }
	if r.status != 200 || json.Unmarshal(r.body, &logs) != nil {
		return failure("fault receipt history", r.status)
	}
	for _, row := range logs {
		if !h.owns[row.ItemID] {
			return errors.New("foreign command receipt")
		}
		if row.ItemID != id {
			continue
		}
		if row.Status != expected[row.RequestID] {
			return errors.New("duplicated or incorrect fault receipt")
		}
		delete(expected, row.RequestID)
		stats.UniqueReceipts++
	}
	if len(expected) != 0 {
		return errors.New("missing fault receipts")
	}
	return nil
}
