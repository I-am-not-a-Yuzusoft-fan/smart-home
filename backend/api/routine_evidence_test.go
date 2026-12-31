package api

import (
	"github.com/google/uuid"
	"testing"
	"time"
)

// Treat model suggestions as data even when the time is resolved exactly.
// Statements in previous turns and the order of the proposal are not proof
// that a particular action belongs to a particular room.
func TestNamedRoutineEvidence(t *testing.T) {
	j := inferenceJob{in: inferenceInput{Mode: "dot", Dialogue: true, Inventory: true}, account: Account{Role: "admin"}}
	j.data.Now = time.Date(2026, 12, 31, 23, 7, 42, 0, time.FixedZone("CST", 8*3600))
	j.data.Tools = agentTools{Enabled: true, Inventory: true, Dot: true, Schedule: true}
	for _, r := range []string{"客厅", "主卧", "书房"} {
		j.data.Items = append(j.data.Items, agentItem{ID: uuid.New(), Name: r + "主灯", Room: r, Kind: "device", TypeKey: "ceiling_light", Schedulable: true})
	}
	const off1 = `{"index":1,"minute":1390,"on":false}`
	const on1 = `{"index":1,"minute":1390,"on":true}`
	const off2 = `{"index":2,"minute":1390,"on":false}`
	const on2 = `{"index":2,"minute":1390,"on":true}`
	const off3 = `{"index":3,"minute":1390,"on":false}`
	const later = `{"index":2,"minute":1410,"on":true}`
	const opposite = "10分的时候关闭客厅主灯，再打开主卧主灯"
	const together = "10分的时候关闭客厅主灯和主卧主灯"
	const timeline = "今晚11点10分关客厅主灯，11点半开主卧主灯"
	for _, tc := range []struct {
		prompt, steps string
		reject        bool
	}{
		{opposite, off1 + "," + on2, false}, {opposite, on2 + "," + off1, false},
		{opposite, on1 + "," + off2, true}, {opposite, off1 + "," + off2, true},
		{opposite, off1, true}, {opposite, off1 + "," + on2 + "," + off3, true},
		{"10分的时候关闭客厅主灯并打开主卧主灯", off1 + "," + on2, false},
		{"10分的时候关客厅主灯、开主卧主灯", off1 + "," + on2, false},
		{"10分的时候把客厅主灯关上，同时把主卧主灯打开", off1 + "," + off2, true},
		{together, off2 + "," + off1, false}, {together, off1 + "," + off3, true},
		{together, off1 + "," + on2, true}, {together, off1 + "," + off1, true},
		{timeline, off1 + "," + later, false}, {timeline, off1 + "," + on2, true},
	} {
		j.in.Prompt = tc.prompt
		raw := `{"tool":"routine","routine":{"title":"晚间","repeat":"once","date":"2026-12-31","actions":[` + tc.steps + `]}}`
		got, _, err := j.interpret([]byte(raw))
		if err != nil || (got.Routine == nil) != tc.reject || (tc.reject && (got.Tool != "reply" || got.Text == "")) {
			t.Errorf("prompt=%s, actions=%s: want reject=%t got %s %q %v", tc.prompt, tc.steps, tc.reject, got.Tool, got.Text, err)
		}
	}
}
