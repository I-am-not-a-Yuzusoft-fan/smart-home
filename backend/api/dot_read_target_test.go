package api

import (
	"fmt"
	"testing"

	"github.com/google/uuid"
)

func TestDotReadingTarget(t *testing.T) {
	first, second, routine := uuid.New(), uuid.New(), uuid.New()
	j := inferenceJob{
		account: Account{Role: "admin", AccessRevision: "current", TimeZone: "Asia/Shanghai"},
		in: inferenceInput{Mode: "dot", Dialogue: true, Inventory: true,
			History: []string{"用户 卧室主灯亮度多少\n助手 上次提到卧室。"}},
		data: agentDashboard{
			Tools: agentTools{Enabled: true, Inventory: true, Dot: true, Schedule: true},
			Items: []agentItem{
				{ID: first, Kind: "device", Room: "客厅", Name: "主灯", TypeKey: "ceiling_light", TypeName: "吸顶灯"},
				{ID: second, Kind: "device", Room: "卧室", Name: "主灯", TypeKey: "ceiling_light", TypeName: "吸顶灯"},
				{ID: uuid.New(), Kind: "device", Room: "书房", Name: "阅读灯", TypeKey: "desk_lamp", TypeName: "智能台灯"},
				{ID: uuid.New(), Kind: "furniture", Room: "客厅", Name: "主灯", TypeKey: "table", TypeName: "桌子"},
			},
			Routines: []dotRoutine{{ID: routine, Access: "current", Zone: "Asia/Shanghai",
				routineInput: routineInput{Actions: []routineAction{{Item: second}}}}},
		},
	}
	check := func(prompt string, index int, allowed bool) {
		t.Helper()
		j.in.Prompt = prompt
		out, observation, err := j.interpret([]byte(fmt.Sprintf(`{"tool":"read","index":%d}`, index)))
		if err != nil {
			t.Fatalf("%s / %d: %v", prompt, index, err)
		}
		if allowed {
			if observation == nil || out.Tool != "read" || out.ItemID != j.data.Items[index-1].ID.String() {
				t.Errorf("%s / %d: valid read rejected: %+v", prompt, index, out)
			}
		} else if observation != nil || out.Tool != "reply" || out.ItemID != "" {
			t.Errorf("%s / %d: read a device without a unique reference: %+v", prompt, index, out)
		}
	}
	check("主灯亮度多少？", 2, false)
	check("帮我看看主灯亮度", 1, false)
	check("查看吸顶灯的亮度", 1, false)
	check("客厅主灯亮度多少？", 1, true)
	check("客厅主灯亮度多少？", 2, false)
	check("卧室的吸顶灯亮度多少？", 2, true)
	check("阅读灯的亮度还是 50% 吗？", 3, true)
	check("书房的台灯亮度多少？", 3, true)
	check("它亮度多少？", 2, false)
	check("客厅主灯亮度多少？", 4, false)

	j.in.ContextRoutineID = &routine
	check("它亮度多少？", 2, false)
	check("刚才那盏灯的亮度多少？", 2, true)
	check("刚才那盏灯的亮度多少？", 1, false)
	check("主灯亮度多少？", 2, false)
	check("客厅主灯亮度多少？", 1, true)
	check("刚才那盏灯的亮度多少？", 3, false)
	j.data.Routines[0].Access = "expired"
	check("它亮度多少？", 2, false)
	j.data.Routines[0].Access = "current"
	j.data.Routines[0].Actions = append(j.data.Routines[0].Actions, routineAction{Item: first})
	check("刚才那盏灯的亮度多少？", 2, false)

	// Existing one-shot previews and non-reading tools retain their contracts.
	j.in.Dialogue = false
	check("主灯亮度多少？", 2, true)
	j.in.Dialogue = true
	check("刚才那个确认完了吗", 2, true)

	j.in.ContextRoutineID = nil
	j.data.Items = j.data.Items[:1]
	check("灯亮度多少？", 1, true)
	check("未知灯具的亮度还是 50% 吗？", 1, false)
}
