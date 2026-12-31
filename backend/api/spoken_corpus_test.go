package api

import (
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"testing"

	"github.com/google/uuid"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
)

// The Python runner expands the pinned Chinese fixtures into proposals. Keep
// all evaluation in memory, ending at the real Dot proposal interpreter.
type spokenProbe struct {
	ID, Prompt string
	Items      []struct {
		Domain, Name, Room string
		MinBrightness      float64
	}
	Proposal json.RawMessage
	Accept   bool
}

func TestSpokenCorpus(t *testing.T) {
	path := os.Getenv("SMART_HOME_SPOKEN_CASES")
	if path == "" {
		t.Skip("run python scripts/check_spoken_intents.py to supply the external fixtures")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var probes []spokenProbe
	if err = json.Unmarshal(data, &probes); err != nil || len(probes) == 0 {
		t.Fatalf("empty or invalid input: %v", err)
	}

	failures := map[string]string{}
	for _, p := range probes {
		if reason := p.check(t); reason != "" {
			failures[p.ID] = reason
			t.Errorf("%s: %s", p.ID, reason)
		}
	}
	// Stable row IDs let the caller report failing fixtures without storing
	// the source utterances, generated UUIDs, or subprocess logs in the repo.
	result, err := json.Marshal(map[string]any{"count": len(probes), "failures": failures})
	if err != nil {
		t.Fatal(err)
	}
	fmt.Printf("SPOKEN_RESULTS=%s\n", result)
}

func (p spokenProbe) check(t *testing.T) string {
	t.Helper()
	job := inferenceJob{
		in:   inferenceInput{Mode: "dot", Inventory: true, Prompt: p.Prompt},
		data: agentDashboard{Tools: agentTools{Enabled: true, Inventory: true, Dot: true, Control: true}},
	}
	for _, d := range p.Items {
		item := agentItem{ID: uuid.New(), Kind: "device", Status: "normal", Name: d.Name, Room: d.Room}
		power := control.CapabilitySpec{Key: "on", Type: "bool", Writable: true}
		minimum, maximum, step := 0.0, 100.0, 1.0
		level := control.CapabilitySpec{Key: "brightness", Type: "number", Min: &minimum, Max: &maximum, Step: &step, Writable: true}
		switch d.Domain {
		case "light":
			minimum = d.MinBrightness
			item.TypeKey, item.TypeName = "ceiling_light", "吸顶灯"
			item.controls = []control.CapabilitySpec{power, level}
		case "fan":
			item.TypeKey, item.TypeName = "fan", "落地扇"
			item.controls = []control.CapabilitySpec{power}
		case "cover":
			item.TypeKey, item.TypeName = "curtain", "窗帘"
			level.Key = "position"
			item.controls = []control.CapabilitySpec{level}
		default:
			t.Fatalf("%s: unmapped device %s", p.ID, d.Domain)
		}
		item.controls = dotCapabilities(item, true, false)
		job.data.Items = append(job.data.Items, item)
	}
	// A malformed, unauthorized or out-of-range proposal is no evidence of
	// semantic protection. Validate the ability to use it before evaluation.
	var model modelProposal
	if err := json.Unmarshal(p.Proposal, &model); err != nil || model.Tool != "switch" || model.Index < 1 || model.Index > len(job.data.Items) {
		t.Fatalf("%s: invalid fixture proposal", p.ID)
	}
	item := job.data.Items[model.Index-1]
	if _, _, err := model.resolve(item); err != nil {
		t.Fatalf("%s: invalid setting: %v", p.ID, err)
	}
	got, observation, err := job.interpret(p.Proposal)
	if err != nil || observation != nil {
		return fmt.Sprintf("unexpected interpreter error or observation (%v)", err)
	}
	if p.Accept {
		if got.Tool != "switch" || got.ItemID != item.ID.String() || !reflect.DeepEqual(got.deviceSetting, model.deviceSetting) {
			return "correct proposal rejected or changed: " + got.Text
		}
	} else if got.Text == "" || !reflect.DeepEqual(got, inferenceResult{Tool: "reply", Text: got.Text}) {
		return "expected reply without action, got " + got.Tool
	}
	return ""
}
