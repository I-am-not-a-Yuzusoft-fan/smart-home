package api

import (
	"encoding/json"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
	"github.com/google/uuid"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestConversationalLevels(t *testing.T) {
	for _, c := range []struct {
		text, cap string
		value     float64
		deny      bool
	}{
		{"书房台灯亮度调到一半", "brightness", 50, false},
		{"书房台灯亮度调到一半", "brightness", 1, true},
		{"把亮度调到一半", "brightness", 28, true},
		{"打开窗帘到一半", "position", 50, false},
		{"把音量设为一半", "volume", 50, false},
		{"亮度调到1%", "brightness", 1, false},
		{"调到百分之二十五", "brightness", 25, false},
		{"调到一半", "brightness", 50, false},
		{"把亮度调到原来的一半", "brightness", 25, false},
		{"调到一半", "target_temp", 50, true},
		{"亮度调到一成", "brightness", 10, false},
		{"亮度调到一成", "brightness", 1, true},
		{"调到七成半", "brightness", 75, false},
	} {
		if controlSettingConflict(c.text, "desk_lamp", c.cap, c.value, nil, nil) != c.deny {
			t.Errorf("unexpected validation for %s -> %s %v", c.text, c.cap, c.value)
		}
	}
	for _, s := range []string{"开启", "关闭", "调到一半", "减半", "一半亮度", "亮度降一半"} {
		if nonImmediateControl(s, "书房台灯") {
			t.Errorf("should allow a review for %s", s)
		}
	}
	for _, s := range []string{"对", "关闭了吗", "没有开启吗", "关闭后提醒我已经关闭", "10分的时候关闭客厅主灯", "十五分时关闭", "10分后关灯"} {
		if !nonImmediateControl(s, "客厅主灯") {
			t.Errorf("should not control on %s", s)
		}
	}
}

func TestMinuteReference(t *testing.T) {
	j := inferenceJob{in: inferenceInput{Mode: "dot", Inventory: true}, account: Account{Role: "admin"}}
	j.data.Now = time.Date(2026, 12, 31, 23, 7, 26, 0, time.FixedZone("CST", 8*3600))
	j.data.Tools = agentTools{Enabled: true, Inventory: true, Dot: true, Control: true}
	j.data.Items = []agentItem{{ID: uuid.New(), Name: "客厅主灯", Room: "客厅", Kind: "device", TypeKey: "ceiling_light", Schedulable: true}}
	for _, p := range []string{"10分的时候关闭客厅主灯", "等到 十 分，帮我关闭客厅主灯", "十分时关客厅主灯"} {
		j.in.Prompt = p
		j.in.History = []string{"用户 现在几点\n助手 现在是晚上11:07（23:07）"}
		raw := []byte(`{"tool":"routine","routine":{"title":"关闭客厅主灯","repeat":"once","date":"2026-12-31","actions":[{"index":1,"minute":1390,"on":false}]}}`)
		got, _, err := j.interpret(raw)
		if err != nil || got.Routine == nil || got.PlannedAt != "2026-12-31T23:07:26+08:00" {
			t.Errorf("lost clock in %s: %+v %v", p, got, err)
		}
		got, _, err = j.interpret([]byte(`{"tool":"switch","index":1,"on":false}`))
		if err != nil || got.Tool != "reply" {
			t.Errorf("timed command became immediate: %+v", got)
		}
	}
}

func TestTaskResultContext(t *testing.T) {
	id, task := uuid.New(), uuid.New()
	j := inferenceJob{in: inferenceInput{Mode: "dot", Inventory: true, Dialogue: true, Prompt: "刚才那个好了吗", ContextRoutineID: &task}, account: Account{Role: "admin"}}
	j.data.Now = time.Now()
	j.account.TimeZone = "Asia/Shanghai"
	j.data.Tools = agentTools{Enabled: true, Inventory: true, Dot: true, Schedule: true}
	j.data.Items = []agentItem{{ID: id, Kind: "device", Name: "客厅主灯", Room: "客厅", TypeKey: "ceiling_light", Schedulable: true}}
	on, minute := false, 1390
	j.account.AccessRevision = "PRIVATE"
	j.data.Routines = []dotRoutine{{ID: task, Zone: "Asia/Shanghai", Access: "PRIVATE", Status: "PRIVATE", routineInput: routineInput{Title: "PRIVATE", Repeat: "once", Date: "2026-12-31", Actions: []routineAction{{Item: id, Minute: &minute, On: &on}}}}}
	data, err := j.payload(nil)
	if err != nil || !strings.Contains(string(data), `"threadTargets":[1]`) || strings.Contains(string(data), "PRIVATE") || strings.Contains(string(data), id.String()) || strings.Contains(string(data), task.String()) || strings.Contains(string(data), "1390") {
		t.Fatalf("task scope: %s %v", data, err)
	}
	for _, tool := range []string{"task_result", "follow_result"} {
		got, _, err := j.interpret([]byte(`{"tool":"` + tool + `","index":1,"text":"假的已关闭"}`))
		if err != nil || got.Tool != tool || got.ItemID != id.String() || got.Text != "" {
			t.Errorf("unexpected tool %v %v", got, err)
		}
		for _, bad := range []string{`,"index":-1`, `,"index":2`, `,"index":1,"on":true`, `,"date":"2026-12-30"`, `,"itemId":"fake"`} {
			_, _, err := j.interpret([]byte(`{"tool":"` + tool + `"` + bad + `}`))
			if err == nil {
				t.Errorf("bad result tool accepted %s", bad)
			}
		}
	}
	foreign := uuid.New()
	j.in.ContextRoutineID = &foreign
	data, _ = j.payload(nil)
	if strings.Contains(string(data), "threadTargets") {
		t.Fatal("other task leaked")
	}
	j.in.ContextRoutineID = &task
	for _, change := range []func(*inferenceJob){
		func(c *inferenceJob) { c.account.TimeZone = "Europe/London" },
		func(c *inferenceJob) { c.account.AccessRevision = "outdated" },
		func(c *inferenceJob) { c.data.Tools.Schedule = false },
	} {
		changed := j
		change(&changed)
		if got := changed.threadTargets(); len(got) != 0 {
			t.Error("stale task context", got)
		}
	}
	for _, test := range []func(*inferenceJob){
		func(j *inferenceJob) { j.in.Mode = "agent" },
		func(j *inferenceJob) { j.account.Role = "member" },
		func(j *inferenceJob) { j.in.Inventory = false },
		func(j *inferenceJob) { j.data.Tools.Dot = false },
		func(j *inferenceJob) { j.in.Dialogue = false },
		func(j *inferenceJob) { j.in.Prompt = "$layout 核对结果" },
		func(j *inferenceJob) { j.in.EditingRoutineID = &task },
	} {
		restricted := j
		test(&restricted)
		data, _ := restricted.payload(nil)
		if slices.Contains(restricted.turn().Tools(), "task_result") || strings.Contains(string(data), "threadTargets") {
			t.Errorf("out of scope: %s", data)
		}
	}
}

func TestMeasuredHalf(t *testing.T) {
	for _, x := range []struct {
		s             string
		key           string
		before, value any
		want          bool
	}{
		{"把亮度调到原来的一半", "brightness", 50., 25., true},
		{"调到当前的一半", "brightness", 50., 1., false},
		{"调到一半", "brightness", 25., 50., true},
		{"把音量减半", "volume", 80., 40., true},
		{"亮度再降一半", "brightness", 30., 50., false},
		{"亮度减半", "brightness", nil, 50., false},
		{"亮度减半", "brightness", 51., 26., false},
		{"调到现在的一半", "on", true, false, false},
		{"把音量减半", "volume", 500., 250., false},
	} {
		if validRelativeHalf(x.s, x.key, x.before, x.value) != x.want {
			t.Errorf("misunderstood %+v", x)
		}
	}
}

func TestProjectedMounting(t *testing.T) {
	var c gen.EditorCanvas
	if err := json.Unmarshal([]byte(`{"walls":[],"rooms":[],"catalog":[{"key":"desk","mount":"floor","name":"书桌"},{"key":"purifier","mount":"floor","name":"净化器"},{"key":"ceiling_light","mount":"ceiling","name":"主灯"}],"items":[{"key":"desk","name":"书桌","type":"书桌","width":140,"depth":70,"x":530,"y":495,"rotation":180},{"key":"purifier","name":"净化器","type":"净化器","width":30,"depth":30,"x":439,"y":495,"rotation":0},{"key":"ceiling_light","name":"主灯","type":"灯","x":530,"y":495,"width":100,"depth":100,"rotation":0},{"key":"desk_lamp","name":"书房台灯","type":"台灯","x":505,"y":488,"width":24,"depth":24,"rotation":0}]}`), &c); err != nil {
		t.Fatal(err)
	}
	rows := []map[string]any{{}, {}, {}, {}}
	projectSupports(&c, rows)
	if rows[1]["surface"] != "floor" || rows[1]["supportedBy"] != nil || rows[2]["surface"] != "ceiling" || rows[3]["supportedBy"] != 1 {
		t.Fatal(rows)
	}
}
