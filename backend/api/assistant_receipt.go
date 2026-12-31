package api

import (
	"bytes"
	"context"
	"encoding/json"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

// An assistant may claim success only for the exact intent that was approved.
// The command handler commits the adapter observation and receipt together.
// Re-read both in one snapshot. A missing, superseded or unverified observation
// is an uncertain outcome, never a reason to send another command.
type assistantReceipt struct {
	control.CommandResult
	Verified    string
	Observation *gen.CapabilityState
}

func (s *Server) dispatchChecked(ctx context.Context, cmd control.Command) (assistantReceipt, error) {
	res, err := s.commands.Handle(ctx, cmd)
	if err != nil {
		return assistantReceipt{}, err
	}
	uncertain := &control.CommandError{Code: "DEVICE_TIMEOUT", Message: "结果待核实，请先查看设备读数和操作记录，不要重复下发。"}
	got, e1 := json.Marshal(res.Value)
	want, e2 := json.Marshal(cmd.Value)
	if res.RequestID != cmd.RequestID || res.Status != "ok" || cmd.Value == nil || e1 != nil || e2 != nil || !bytes.Equal(got, want) {
		return assistantReceipt{}, uncertain
	}
	// The in-memory demonstration has no physical driver or durable receipt.
	if s.db() == nil {
		if !s.options.Demo {
			return assistantReceipt{}, uncertain
		}
		return assistantReceipt{CommandResult: res, Verified: "demo"}, nil
	}
	// Return the exact snapshot used for verification. A second user or a
	// delayed websocket packet may race the next question in the same chat.
	obs := gen.CapabilityState{ItemId: cmd.ItemID, CapabilityKey: cmd.CapabilityKey, Value: res.Value}
	var simulation bool
	var source string
	err = s.db().QueryRow(ctx, `SELECT t.driver='simulator', cs.source::text, cs.updated_at
 FROM command_log c JOIN item i ON i.id=c.item_id AND i.household_id=c.household_id
 JOIN item_type t ON t.key=i.type_key
 JOIN capability_state cs ON cs.item_id=i.id AND cs.capability_key=c.capability_key
 WHERE c.household_id=$1 AND c.request_id=$2 AND c.created_by=$3
 AND c.item_id=$4 AND c.capability_key=$5 AND c.target=$6::jsonb
 AND c.status='ok' AND c.completed_at IS NOT NULL AND c.applied_value=c.target
 AND cs.value=c.applied_value AND cs.source<>'timeout'
 AND (t.driver='simulator' OR cs.source='device')`,
		store.HouseholdFrom(ctx), cmd.RequestID, cmd.CreatedBy, cmd.ItemID, cmd.CapabilityKey, want).Scan(&simulation, &source, &obs.UpdatedAt)
	if err != nil {
		return assistantReceipt{}, uncertain
	}
	proof := "device"
	if simulation {
		proof = "simulator"
	}
	obs.Source = gen.CapabilityStateSource(source)
	return assistantReceipt{CommandResult: res, Verified: proof, Observation: &obs}, nil
}
