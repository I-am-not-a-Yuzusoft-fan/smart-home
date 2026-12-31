package api

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestDotRevisionPrivateContext(t *testing.T) {
	id, target := uuid.New(), uuid.New()
	minute, on := 1080, true
	job := inferenceJob{in: inferenceInput{Mode: "dot", Inventory: true, Prompt: "把刚才的改到晚上八点", EditingRoutineID: &id}, account: Account{Role: "admin"}}
	job.data.Tools = agentTools{Enabled: true, Dot: true, Inventory: true, Control: true, Memory: true}
	job.data.Items = []agentItem{{ID: uuid.New(), Name: "台灯", Schedulable: true}, {ID: target, Name: "小灯", Schedulable: true}}
	job.data.Routines = []dotRoutine{
		{ID: uuid.New(), routineInput: routineInput{Title: "不应出现的其他任务"}},
		{ID: id, routineInput: routineInput{Title: "私人标题", Repeat: "weekdays", Actions: []routineAction{{Item: target, Minute: &minute, On: &on}}}, Access: "private-scope", Targets: []routineTarget{{Name: "小灯", Stamp: "private-stamp"}}},
	}
	raw, err := job.payload(nil)
	if err != nil {
		t.Fatal(err)
	}
	var payload struct {
		EditingRoutine struct {
			Repeat  string
			Actions []struct {
				Index  int
				On     bool
				Minute int
			}
		}
		Tools []string
	}
	if json.Unmarshal(raw, &payload) != nil || payload.EditingRoutine.Repeat != "weekdays" || len(payload.EditingRoutine.Actions) != 1 {
		t.Fatal("missing schedule")
	}
	a := payload.EditingRoutine.Actions[0]
	if a.Index != 2 || !a.On || a.Minute != 1080 || job.turn().Allows("switch") || !job.turn().Allows("routine") {
		t.Fatalf("incorrect projection %+v", payload)
	}
	for _, private := range []string{id.String(), target.String(), "私人标题", "其他任务", "private-scope", "private-stamp"} {
		if strings.Contains(string(raw), private) {
			t.Fatal("unexpected private field in projection")
		}
	}
	bad := func(j inferenceJob) {
		t.Helper()
		if _, err := j.payload(nil); err == nil {
			t.Fatal("invalid task context accepted")
		}
	}
	copy := job
	copy.in.Inventory = false
	bad(copy)
	copy = job
	copy.account.Role = "member"
	bad(copy)
	copy = job
	copy.in.Mode = "agent"
	bad(copy)
	copy = job
	copy.data.Routines = nil
	bad(copy)
	copy = job
	copy.data.Items = job.data.Items[:1]
	bad(copy)
	copy = job
	copy.in.EditingRoutineID = nil
	ordinary, err := copy.payload(nil)
	if err != nil || strings.Contains(string(ordinary), "editingRoutine") {
		t.Fatal("no schedule should be shared in ordinary chat")
	}
}

func TestDotProposalSuppressesUntrustedSuccess(t *testing.T) {
	j := inferenceJob{in: inferenceInput{Mode: "dot", Prompt: "每天早上9点打开书房的台灯", Inventory: true}, account: Account{Role: "admin"}}
	j.data.Tools = agentTools{Enabled: true, Dot: true, Inventory: true}
	j.data.Now = time.Date(2026, 12, 31, 23, 59, 10, 0, time.FixedZone("CST", 8*3600))
	j.data.Items = []agentItem{{ID: uuid.New(), Name: "书房台灯", Room: "书房", Kind: "device", TypeKey: "desk_lamp", Schedulable: true}, {ID: uuid.New(), Name: "客厅台灯", Room: "客厅", Kind: "device", TypeKey: "desk_lamp", Schedulable: true}}
	p := `{"tool":"routine","routine":{"title":"阅读","repeat":"daily","actions":[{"index":1,"minute":540,"on":true}]},"text":"已发布且运行成功"}`
	got, _, err := j.interpret([]byte(p))
	if err != nil || got.Routine == nil || got.Text != "" {
		t.Fatal("proposal is not a publication receipt")
	}
	if got.PlannedAt != "2026-12-31T23:59:10+08:00" {
		t.Fatal("the preview must carry the same home time that the model saw")
	}
	got, _, err = j.interpret([]byte(strings.Replace(p, `"index":1`, `"index":2`, 1)))
	if err != nil || got.Tool != "reply" || got.Routine != nil || got.Text == "" || got.PlannedAt != "" {
		t.Fatal("explicit room conflict should ask instead of previewing")
	}
}

func TestDotInterruptedTurnCannotAct(t *testing.T) {
	j := inferenceJob{in: inferenceInput{Mode: "dot", Inventory: true}, account: Account{Role: "admin"}}
	j.data.Tools = agentTools{Enabled: true, Dot: true, Inventory: true, Control: true, Memory: true, Reminders: true}
	for phrase, proposal := range map[string]string{
		"把书房台灯的亮度调到……": `{"tool":"switch","index":1,"capability":"brightness","value":40}`,
		"时间改到，呃那个……":   `{"tool":"routine","routine":{"title":"误猜","actions":[{"index":1,"minute":600,"on":true}]}}`,
		"等一下我还没说完":     `{"tool":"remember","text":"不能记成习惯"}`,
	} {
		j.in.Prompt = phrase
		result, obs, err := j.interpret([]byte(proposal))
		if err != nil || obs != nil || result.Tool != "reply" || result.ItemID != "" || result.Routine != nil || result.Text == "" {
			t.Errorf("unexpected proposal for interrupted turn %q: %+v %v", phrase, result, err)
		}
	}
}

func TestDotRoutineRequiresSchedulingIntent(t *testing.T) {
	j := inferenceJob{in: inferenceInput{Mode: "dot", Inventory: true}, account: Account{Role: "admin"}}
	j.data.Tools = agentTools{Enabled: true, Dot: true, Inventory: true}
	j.data.Items = []agentItem{{ID: uuid.New(), Name: "书房台灯", Room: "书房", Kind: "device", TypeKey: "desk_lamp", Schedulable: true}}
	p := `{"tool":"routine","routine":{"title":"阅读","repeat":"daily","actions":[{"index":1,"minute":540,"on":true}]}}`
	for _, tc := range []struct {
		prompt   string
		schedule bool
	}{
		{"我到家了，帮我打开书房的台灯", false},
		{"现在打开书房台灯", false},
		{"我刚到家", false},
		{"书房台灯已经开着了", false},
		{"我出门了，麻烦关灯", false},
		{"家里的台灯开着吗", false},
		{"帮我配置一套5回家流程", true},
		{"我刚到家，晚上9点打开书房台灯", true},
		{"每天早上九点帮我打开书房台灯", true},
		{"现在帮我配置一个到家流程", true},
		{"我到家以后，请自动打开书房台灯", true},
	} {
		j.in.Prompt = tc.prompt
		got, _, err := j.interpret([]byte(p))
		if err != nil || (got.Routine != nil) != tc.schedule || !tc.schedule && (got.Tool != "reply" || got.PlannedAt != "" || got.Text == "") {
			t.Errorf("schedule intent %q: %+v %v", tc.prompt, got, err)
		}
	}
}
