package api

import (
	"strconv"
	"testing"
	"time"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/google/uuid"
)

func TestConversationSpokenHourInHomeZone(t *testing.T) {
	now := time.Date(2027, 1, 1, 13, 32, 1, 0, time.FixedZone("home", 8*3600))
	for _, tc := range []struct{ date, hour, want string }{
		{"今天", "一点三十四分", "01-01 13:34"},
		{"", "1点34分", "01-01 13:34"},
		{"", "凌晨的一点三十四分", "01-02 01:34"},
		{"", "凌晨的三点", "01-02 03:00"},
		{"明天", "1点34分", "01-02 01:34"},
		{"今天", "凌晨1点34分", ""},
		{"今天", "01:34", ""},
		{"今天", "01点34分", ""},
		{"今天", "1点31分", ""},
		{"", "1点31分", "01-02 01:31"},
	} {
		at, problem := absoluteReference(now, tc.date, timeReference.FindStringSubmatch(tc.hour))
		if tc.want == "" && problem == "" || tc.want != "" && (problem != "" || at.Format("01-02 15:04") != tc.want) {
			t.Errorf("%s%s: got %v %q, want %q", tc.date, tc.hour, at, problem, tc.want)
		}
	}
}

func TestConversationClockActionDirection(t *testing.T) {
	for _, tc := range []struct{ prompt, want string }{
		{"明天21:55开启阅读灯，仅一次", "打开"},
		{"今天一点三十四分关阅读灯，只执行一次", "关闭"},
		{"10分的时候关客厅主灯", "关闭"},
		{"十分钟后开客厅主灯", "打开"},
		{"十五分时给我关掉客厅主灯", "关闭"},
		{"下个小时的十分关客厅主灯", "关闭"},
		{"23:10时关客厅主灯", "关闭"},
		{"等到 十 分，帮我把客厅主灯关了", "关闭"},
		{"设置定时任务，在今天晚上11:10分的时候关闭客厅主灯", "关闭"},
		{"那就10分的时候打开玄关灯", "打开"},
		{"明早七点把玄关灯打开", "打开"},
		{"明早七点把开关打开", "打开"},
		{"明天上午七点一刻把关灯器打开", "打开"},
		{"10分的时候打开关灯器", "打开"},
		{"10分的时候打开玄关开关", "打开"},
		{"明天傍晚七点关闭客厅主灯", "关闭"},
		{"10分的时候关闭客厅主灯并打开主卧主灯", ""},
		{"10分的时候关客厅主灯、开主卧主灯", ""},
		{"10分的时候关客厅主灯、主卧主灯", "关闭"},
		{"23:10玄关", ""},
		{"23:10开关", ""},
		{"23:10关灯器", ""},
		{"23:10关闭客厅主灯，同时打开卧室主灯", ""},
		{"23:10开客厅灯再关卧室灯", ""},
		{"23:10关客厅主灯吗", ""},
		{"23:10先别关客厅主灯", ""},
	} {
		if got := clockActionText(tc.prompt); got != tc.want {
			t.Errorf("%s: got %q want %q", tc.prompt, got, tc.want)
		}
	}
}

func TestConversationClockReferences(t *testing.T) {
	j := inferenceJob{in: inferenceInput{Mode: "dot"}}
	j.data.Now = time.Date(2026, 12, 31, 23, 7, 48, 0, time.FixedZone("CST", 8*3600))
	for _, tc := range []struct {
		prompt, date, clock string
		minute              int
	}{
		{"请帮我十分的时候关闭客厅主灯", "2026-12-31", "23:10", 1390},
		{"请帮我十分钟之后关闭客厅主灯", "2026-12-31", "23:17", 1397},
		{"再过十分钟关闭客厅主灯", "2026-12-31", "23:17", 1397},
		{"半个小时后关闭客厅主灯", "2026-12-31", "23:37", 1417},
		{"一小时十分钟后关闭客厅主灯", "2027-01-01", "00:17", 17},
		{"１个半小时后关闭客厅主灯", "2027-01-01", "00:37", 37},
		{"二十三点十分的时候关闭客厅主灯", "2026-12-31", "23:10", 1390},
		{"设置定时任务，在今天晚上11:10分的时候关闭客厅主灯", "2026-12-31", "23:10", 1390},
		{"明天凌晨零点零五分关闭客厅主灯", "2027-01-01", "00:05", 5},
		{"今晚十二点半关闭客厅主灯", "2027-01-01", "00:30", 30},
		{"那就10分的时候关闭客厅主灯", "2026-12-31", "23:10", 1390},
		{"你到十分的时候帮我把客厅主灯关了", "2026-12-31", "23:10", 1390},
		{"23:9关闭客厅主灯", "2026-12-31", "23:09", 1389},
		{"下个小时的10分关闭客厅主灯", "2027-01-01", "00:10", 10},
		{"明早七点十五关闭客厅主灯", "2027-01-01", "07:15", 435},
		{"明天早上七点三刻关闭客厅主灯", "2027-01-01", "07:45", 465},
		{"今晚十一点一刻关闭客厅主灯", "2026-12-31", "23:15", 1395},
		{"明早七点过一刻关闭客厅主灯", "2027-01-01", "07:15", 435},
		{"等十分钟后关闭客厅主灯", "2026-12-31", "23:17", 1397},
		{"从现在开始，十分钟后关闭客厅主灯", "2026-12-31", "23:17", 1397},
		{"从现在起十分钟后把客厅主灯关了", "2026-12-31", "23:17", 1397},
		{"下一个小时的10分关闭客厅主灯", "2027-01-01", "00:10", 10},
		{"然后在10分执行关闭客厅主灯", "2026-12-31", "23:10", 1390},
		{"一百二十分钟后关闭客厅主灯", "2027-01-01", "01:07", 67},
		{"今晚零点五分关闭客厅主灯", "2027-01-01", "00:05", 5},
		{"明晚十二点半关闭客厅主灯", "2027-01-02", "00:30", 30},
		{"明天中午十二点半关闭客厅主灯", "2027-01-01", "12:30", 750},
		{"明天中午十一点半关闭客厅主灯", "2027-01-01", "11:30", 690},
		{"明天中午11:30关闭客厅主灯", "2027-01-01", "11:30", 690},
		{"明天正午十二点关闭客厅主灯", "2027-01-01", "12:00", 720},
		{"明天中午一点半关闭客厅主灯", "2027-01-01", "13:30", 810},
		{"明天中午13:15关闭客厅主灯", "2027-01-01", "13:15", 795},
		{"明天午后两点关闭客厅主灯", "2027-01-01", "14:00", 840},
		{"明天傍晚七点关闭客厅主灯", "2027-01-01", "19:00", 1140},
		{"明天晚间九点关闭客厅主灯", "2027-01-01", "21:00", 1260},
		{"明天晚7:30关闭客厅主灯", "2027-01-01", "19:30", 1170},
		{"明天夜里十一点关闭客厅主灯", "2027-01-01", "23:00", 1380},
		{"明天清晨六点关闭客厅主灯", "2027-01-01", "06:00", 360},
		{"今晚23:15关闭客厅主灯", "2026-12-31", "23:15", 1395},
		{"修改定时流程，明天七点关闭客厅主灯", "2027-01-01", "07:00", 420},
	} {
		t.Run(tc.prompt, func(t *testing.T) {
			j.in.Prompt = tc.prompt
			ref, reason := j.clockReference()
			if !hasDeferredTime(tc.prompt) || ref == nil || reason != "" || *ref != (clockReference{tc.date, tc.minute, tc.clock}) {
				t.Errorf("deferred=%v ref=%+v clarification=%q", hasDeferredTime(tc.prompt), ref, reason)
			}
		})
	}
}

func TestConversationClockRequiresRevisionContext(t *testing.T) {
	j := inferenceJob{in: inferenceInput{Mode: "dot", Prompt: "把第二步改到23:30", EditingPreview: &routineRevision{Token: uuid.New()}}}
	j.data.Now = time.Date(2026, 12, 31, 23, 7, 48, 0, time.FixedZone("CST", 8*3600))
	if ref, reason := j.clockReference(); ref == nil || ref.Minute != 1410 || reason != "" {
		t.Fatalf("an unchecked preview must not disable clock validation: %+v %q", ref, reason)
	}
	j.in.EditingPreview = nil
	j.priorPreview = &dotRoutine{}
	if ref, reason := j.clockReference(); ref != nil || reason != "" {
		t.Fatalf("a revision time must not apply to all previous steps: %+v %q", ref, reason)
	}
}

func TestConversationClockGuardsEveryProposedAction(t *testing.T) {
	j := inferenceJob{in: inferenceInput{Mode: "dot", Inventory: true}, account: Account{Role: "admin"}}
	j.data.Now = time.Date(2026, 12, 31, 23, 7, 48, 0, time.FixedZone("CST", 8*3600))
	j.data.Tools = agentTools{Enabled: true, Inventory: true, Dot: true, Control: true}
	j.data.Items = []agentItem{
		{ID: uuid.New(), Name: "客厅主灯", Room: "客厅", Kind: "device", TypeKey: "ceiling_light", Schedulable: true},
		{ID: uuid.New(), Name: "书房主灯", Room: "书房", Kind: "device", TypeKey: "ceiling_light", Schedulable: true},
	}
	j.in.Prompt = "请帮我十分钟之后关闭客厅主灯和书房主灯"
	const start = `{"tool":"routine","routine":{"title":"关灯","repeat":"once","date":"2026-12-31","actions":[{"index":1,"minute":1397,"on":false},{"index":2,"minute":`
	const end = `,"on":false}]}}`
	got, _, err := j.interpret([]byte(start + "1397" + end))
	if err != nil || got.Routine == nil || len(got.Routine.Actions) != 2 {
		t.Fatalf("expected two simultaneous actions: %+v %v", got, err)
	}
	for _, proposal := range []string{
		start + "1390" + end,
		`{"tool":"routine","routine":{"title":"关灯","repeat":"daily","actions":[{"index":1,"minute":1397,"on":false}]}}`,
		`{"tool":"routine","routine":{"title":"关灯","repeat":"once","date":"2027-01-01","actions":[{"index":1,"minute":1397,"on":false}]}}`,
		`{"tool":"switch","index":1,"on":false}`,
	} {
		got, _, err = j.interpret([]byte(proposal))
		if err != nil || got.Tool != "reply" || got.Routine != nil {
			t.Errorf("unexpected tool for %s: %+v %v", proposal, got, err)
		}
	}
}

func TestConversationClockReplyUsesShortPowerVerb(t *testing.T) {
	j := inferenceJob{in: inferenceInput{Mode: "dot", Inventory: true, Dialogue: true}, account: Account{Role: "admin"}}
	j.data.Now = time.Date(2026, 12, 31, 23, 7, 42, 0, time.FixedZone("CST", 8*3600))
	j.data.Tools = agentTools{Enabled: true, Inventory: true, Dot: true, Schedule: true}
	j.data.Items = []agentItem{{ID: uuid.New(), Name: "客厅主灯", Room: "客厅", Kind: "device", TypeKey: "ceiling_light", Schedulable: true}}
	for _, tc := range []struct {
		prompt string
		minute int
		on     bool
	}{
		{"10分的时候关客厅主灯", 1390, false},
		{"10分的时候开客厅主灯", 1390, true},
		{"十分钟后关客厅主灯", 1397, false},
	} {
		j.in.Prompt = tc.prompt
		got, _, err := j.interpret([]byte(`{"tool":"reply","text":"我到时候会帮你安排。"}`))
		if err != nil || got.ClockReference == nil || got.ClockReference.Minute != tc.minute || got.PlannedAt == "" || got.Routine != nil || got.Text == "我到时候会帮你安排。" {
			t.Errorf("missing review for %s: %+v %v", tc.prompt, got, err)
		}
		for _, on := range []bool{false, true} {
			raw := `{"tool":"routine","routine":{"title":"客厅主灯","actions":[{"index":1,"on":` + strconv.FormatBool(on) + `}]}}`
			got, _, err = j.interpret([]byte(raw))
			if (on == tc.on) != (got.Routine != nil) {
				t.Errorf("%s accepted on=%v incorrectly: %+v %v", tc.prompt, on, got, err)
			}
		}
	}
}

func TestConversationClockClarifiesOnlyUnsafeRequests(t *testing.T) {
	j := inferenceJob{in: inferenceInput{Mode: "dot"}}
	j.data.Now = time.Date(2026, 12, 31, 23, 7, 48, 0, time.FixedZone("CST", 8*3600))
	for _, prompt := range []string{
		"设置定时任务，在今天11:10分的时候关闭客厅主灯",
		"今天23:07关闭客厅主灯",
		"23:07关闭客厅主灯",
		"2026-12-30 23:15关闭客厅主灯",
		"2027-02-29 23:15关闭客厅主灯",
		"每天10分的时候关闭客厅主灯",
		"明天10分的时候关闭客厅主灯",
		"10分的时候，20分的时候关闭客厅主灯",
		"10分钟后，20分钟后关闭客厅主灯",
		"零分钟后关闭客厅主灯",
		"10081分钟后关闭客厅主灯",
		"每天十分钟后关闭客厅主灯",
		"1.5小时后关闭客厅主灯",
		"负十分钟后关闭客厅主灯",
		"十分钟关闭客厅主灯",
		"半分钟后关闭客厅主灯",
		"十秒后关闭客厅主灯",
		"十分钟后关客厅主灯，现在打开主卧主灯",
		"现在先开主卧主灯，十分钟后关闭客厅主灯",
		"马上关客厅主灯，23:30再打开",
		"10分关客厅主灯，20分打开主卧主灯",
		"10分，20分关闭客厅主灯",
		"每个小时的10分关闭客厅主灯",
		"一百二分钟后关闭客厅主灯",
		"今天下一个小时的10分关闭客厅主灯",
		"现在把主卧主灯打开，十分钟后关客厅主灯",
		"工作日晚上十二点半关闭客厅主灯",
		"周末晚上零点五分关闭客厅主灯",
		"明天上午十二点关闭客厅主灯",
		"明天晚上1点关闭客厅主灯",
		"明天夜里两点关闭客厅主灯",
		"明天中午九点半关闭客厅主灯",
		"明天中午零点关闭客厅主灯",
		"明天晚上14:30关闭客厅主灯",
		"明天晚上十一点开客厅主灯，一点关闭",
		"工作日晚上十一点开客厅主灯，十二点关闭",
		"明天早上十二点半关闭客厅主灯",
		"明天晚上十一点打开客厅主灯，零点五分关闭主卧主灯",
		"工作日晚上十一点打开客厅主灯，1:00关闭主卧主灯",
	} {
		j.in.Prompt = prompt
		if ref, reason := j.clockReference(); !nonImmediateControl(prompt, "客厅主灯") || ref != nil || reason == "" {
			t.Errorf("%s: expected clarification, got %+v %q", prompt, ref, reason)
		}
	}
	for _, prompt := range []string{"每天11:10关灯", "工作日七点开灯，九点关灯", "帮我配置一套五点回家流程", "调亮一点", "我给它打十分", "亮度调到十分之一",
		"工作日凌晨零点五分关闭客厅主灯", "周末晚上十一点一刻关闭客厅主灯", "每晚十二点一刻关闭客厅主灯", "明天晚上十一点打开客厅主灯，十一点半关闭主卧主灯",
		"明天中午十一点开客厅主灯，十一点半关闭", "明天中午十二点开客厅主灯，一点半关闭", "明天傍晚六点开客厅主灯，七点半关闭",
	} {
		j.in.Prompt = prompt
		if ref, reason := j.clockReference(); ref != nil || reason != "" {
			t.Errorf("%s: unexpected reference %+v %q", prompt, ref, reason)
		}
	}
}

func TestConversationClockNeverSwitchesBeforeReview(t *testing.T) {
	j := inferenceJob{in: inferenceInput{Mode: "dot", Inventory: true, Dialogue: true}, account: Account{Role: "admin"}}
	j.data.Now = time.Date(2026, 12, 31, 23, 7, 48, 0, time.FixedZone("CST", 8*3600))
	j.data.Tools = agentTools{Enabled: true, Inventory: true, Dot: true, Control: true}
	j.data.Items = []agentItem{{ID: uuid.New(), Name: "客厅主灯", Room: "客厅", Kind: "device", TypeKey: "ceiling_light", Schedulable: true,
		controls: []control.CapabilitySpec{{Key: "on", Type: "bool", Writable: true}}}}
	for _, prompt := range []string{"那就10分的时候关闭客厅主灯", "23:9关闭客厅主灯", "下个小时的10分关闭客厅主灯", "然后在10分执行关闭客厅主灯", "今天23:10关闭客厅主灯，明早七点再打开", "10分的时候关闭客厅主灯"} {
		j.in.Prompt = prompt
		got, _, err := j.interpret([]byte(`{"tool":"switch","index":1,"on":false}`))
		if err != nil || got.Tool == "switch" || got.On != nil || got.ItemID != "" {
			t.Errorf("premature %s -> %s on=%v err=%v", prompt, got.Tool, got.On, err)
		}
	}
	j.in.Prompt = "现在关闭客厅主灯"
	got, _, err := j.interpret([]byte(`{"tool":"switch","index":1,"on":false}`))
	if err != nil || got.Tool != "switch" || got.On == nil || *got.On {
		t.Fatalf("lost immediate switch: %+v %v", got, err)
	}
}
