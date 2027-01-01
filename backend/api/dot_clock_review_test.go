package api

import (
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestDotListIsNotATimeRevision(t *testing.T) {
	j := inferenceJob{in: inferenceInput{Mode: "dot", Dialogue: true, Inventory: true}, account: Account{Role: "admin"}}
	j.data.Tools = agentTools{Enabled: true, Inventory: true, Dot: true}
	for _, prompt := range []string{"就是改成凌晨三点20关闭阅读灯", "改成凌晨的三点", "把定时任务改到凌晨两点", "三点20的时候关闭阅读灯", "定时三点二十分打开所有灯", "不要打开定时任务", "任务为什么没执行"} {
		j.in.Prompt = prompt
		if j.turn().Allows("list_routines") {
			t.Errorf("unexpected navigation offered for %q", prompt)
		}
		got, _, _ := j.interpret([]byte(`{"tool":"list_routines"}`))
		if got.Tool == "list_routines" {
			t.Errorf("unexpected list for %q", prompt)
		}
	}
	for _, prompt := range []string{"列出我的计划", "我的定时任务", "我有哪些定时任务？", "帮我看看已经暂停的任务", "查看明天的定时任务", "列出我设置的开灯任务"} {
		j.in.Prompt = prompt
		if !j.turn().Allows("list_routines") {
			t.Errorf("lost legitimate listing: %q", prompt)
		}
	}
}

func TestDotSpokenHourMatchesNamedDevice(t *testing.T) {
	j := inferenceJob{in: inferenceInput{Mode: "dot", Dialogue: true, Inventory: true}, account: Account{Role: "admin"}}
	j.data.Now = time.Date(2027, 1, 1, 13, 32, 1, 0, time.FixedZone("home", 8*3600))
	j.data.Tools = agentTools{Enabled: true, Inventory: true, Dot: true}
	j.data.Items = []agentItem{{ID: uuid.New(), Name: "阅读灯", Kind: "device", TypeKey: "lamp", Schedulable: true}}
	for _, prompt := range []string{"今天1点34分开阅读灯", "1点34分开启阅读灯，仅一次"} {
		j.in.Prompt = prompt
		got, _, err := j.interpret([]byte(`{"tool":"routine","routine":{"title":"读书","actions":[{"index":1,"on":true}]}}`))
		if err != nil || got.Routine == nil || got.Routine.Date != "2027-01-01" || *got.Routine.Actions[0].Minute != 814 {
			t.Errorf("%s %+v %v", prompt, got, err)
		}
	}
	j.in.Prompt = "今天1点34分开阅读灯"
	const wrongClock = `{"tool":"routine","routine":{"title":"读书","actions":[{"index":1,"on":true,"minute":94}]}}`
	for _, tc := range []struct {
		value  string
		choice bool
	}{
		{wrongClock, true},
		{strings.Replace(wrongClock, "true", "false", 1), false},
	} {
		out, _, err := j.interpret([]byte(tc.value))
		if err != nil || out.Routine != nil || out.ClockReference != nil || out.Tool != "reply" || (out.ClockChoice != nil) != tc.choice || tc.choice && (out.ClockChoice.Minute != 814 || out.PlannedAt == "") {
			t.Errorf("clock conflict must require clarification: %+v %v", out, err)
		}
	}
}

func TestDotUsesHouseholdClockForMissingFields(t *testing.T) {
	j := inferenceJob{in: inferenceInput{Mode: "dot", Dialogue: true, Inventory: true, Prompt: "10分的时候关闭客厅主灯"}, account: Account{Role: "admin"}}
	j.data.Now = time.Date(2026, 12, 31, 23, 7, 42, 0, time.FixedZone("CST", 8*3600))
	j.data.Tools = agentTools{Enabled: true, Inventory: true, Dot: true, Schedule: true}
	j.data.Items = []agentItem{{ID: uuid.New(), Name: "客厅主灯", Room: "客厅", Kind: "device", TypeKey: "ceiling_light", Schedulable: true}}
	const action = `{"tool":"routine","routine":{"title":"关灯","actions":[{"index":1,"on":false}]}}`
	got, _, err := j.interpret([]byte(action))
	if err != nil || got.Routine == nil || got.Routine.Repeat != "once" || got.Routine.Date != "2026-12-31" || len(got.Routine.Actions) != 1 || *got.Routine.Actions[0].Minute != 1390 || *got.Routine.Actions[0].On || got.PlannedAt == "" {
		t.Fatalf("unanchored schedule %+v %v", got, err)
	}
	for _, bad := range []string{strings.Replace(action, "false", "true", 1), strings.Replace(action, `"on":false`, `"minute":1389,"on":false`, 1), strings.Replace(action, `"index":1,`, "", 1)} {
		got, _, _ := j.interpret([]byte(bad))
		if got.Routine != nil {
			t.Fatal("accepted a contradictory draft", bad)
		}
	}
	const narration = `{"tool":"reply","text":"到时我会帮你关掉灯。"}`
	got, _, err = j.interpret([]byte(narration))
	if err != nil || got.Tool != "reply" || got.ClockReference == nil || got.ClockReference.Minute != 1390 || !strings.Contains(got.Text, "尚未发布") || strings.Contains(got.Text, "我会") {
		t.Fatalf("false promise or missing time %+v", got)
	}
	feedback, _ := j.explanationTask(&proposalFeedback{Code: "arguments_not_verified"})
	if !strings.Contains(string(feedback), `"minute":1390`) || strings.Contains(string(feedback), j.data.Items[0].ID.String()) {
		t.Fatal(string(feedback))
	}
	for _, s := range []string{"10分的时候关客厅主灯", "10分的时候把客厅主灯关掉"} {
		j.in.Prompt = s
		got, _, _ := j.interpret([]byte(action))
		if got.Routine == nil {
			t.Error("lost abbreviated action", s)
		}
	}
	j.data.Tools.Control = true
	j.in.Prompt = "5分的时候关闭客厅主灯"
	got, _, _ = j.interpret([]byte(narration))
	if strings.Contains(got.Text, "我会") || !strings.Contains(got.Text, "23:05") || got.Routine != nil {
		t.Error("expected a question about passed minute", got)
	}
	for _, f := range j.dotFunctions(false) {
		if f.Name == "switch" {
			t.Error("immediate control should not be offered for timed requests")
		}
	}
	// The first task can be previewed when the scheduler is still off.
	j.in.Prompt = "10分的时候关闭客厅主灯"
	j.data.Tools.Schedule = false
	got, _, _ = j.interpret([]byte(action))
	if got.Routine == nil || j.data.Tools.Schedule {
		t.Error("first draft should not start the scheduler")
	}
	j.data.Tools.Schedule = true
	for _, s := range []string{"为什么10分的时候关闭客厅主灯", "10分的时候关闭客厅主灯吗", "10分的时候提醒我关闭客厅主灯", "不要在10分的时候关闭客厅主灯", "假如10分的时候关闭客厅主灯", "等我说完"} {
		j.in.Prompt = s
		got, _, _ := j.interpret([]byte(narration))
		if got.ClockReference != nil || got.Routine != nil {
			t.Error("misread question as a review", s)
		}
		got, _, _ = j.interpret([]byte(action))
		if got.Routine != nil {
			t.Error("manufactured missing plan fields", s)
		}
		got, _, _ = j.interpret([]byte(`{"tool":"routine","routine":{"title":"关灯","repeat":"once","date":"2026-12-31","actions":[{"index":1,"minute":1390,"on":false}]}}`))
		if got.Routine != nil {
			t.Error("should not turn a non-command into a plan", s)
		}
	}
}

func TestSingleNamedDeviceDoesNotExpandIntoAnExtraStep(t *testing.T) {
	j := inferenceJob{in: inferenceInput{Mode: "dot", Inventory: true, Dialogue: true}, account: Account{Role: "admin"}}
	j.data.Now = time.Date(2026, 12, 31, 23, 7, 42, 0, time.FixedZone("CST", 8*3600))
	j.data.Tools = agentTools{Enabled: true, Inventory: true, Dot: true, Control: true}
	for _, room := range []string{"客厅", "主卧"} {
		j.data.Items = append(j.data.Items, agentItem{ID: uuid.New(), Name: room + "主灯", Room: room, Kind: "device", TypeKey: "ceiling_light", Schedulable: true})
	}
	const pair = `{"tool":"routine","routine":{"title":"晚安","repeat":"once","date":"2026-12-31","actions":[{"index":1,"minute":1390,"on":false},{"index":2,"minute":1390,"on":true}]}}`
	for _, p := range []string{"10分的时候关闭客厅主灯，我准备睡了", "10分的时候关闭客厅主灯，拜托了", "10分的时候关闭客厅主灯，晚安", "修改定时流程，10分的时候关客厅主灯"} {
		j.in.Prompt = p
		got, _, _ := j.interpret([]byte(pair))
		if got.Routine != nil {
			t.Error("added second room:", p)
		}
	}
	j.in.Prompt = "10分的时候关闭客厅主灯，再打开主卧主灯"
	if got, _, e := j.interpret([]byte(pair)); e != nil || got.Routine == nil {
		t.Error("lost actual second step", got, e)
	}
}
