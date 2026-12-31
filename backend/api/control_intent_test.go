package api

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/policy"
)

func TestControlIntentWrongRoom(t *testing.T) {
	f := newHarnessFixture(t)
	f.input["utterance"] = "请关闭卧室的主灯"
	f.input["canvas"] = json.RawMessage(`{"rooms":[],"walls":[],"items":[{"name":"客厅主灯","key":"ceiling_light","type":"吸顶灯","room":"客厅"},{"name":"卧室主灯","key":"ceiling_light","type":"吸顶灯","room":"卧室"}]}`)
	f.reply = `{"edit":{"op":"control","item":1,"capability":"on","value":false}}`
	assertControlClarification(t, f.parse(t, 200))
	// Structural validation must take precedence over conversational
	// clarification, even if the prompt grants no device action at all.
	f.input["utterance"] = "旋转椅子90度"
	f.reply = `{"edit":{"op":"deleteItem","item":1},"action":"turn_on","ref":"d1"}`
	f.parse(t, 422)
	f.input["utterance"] = "请关闭卧室的主灯"
	delete(f.input, "focusItem")
	delete(f.input, "canvas")
	f.input["fullEditor"] = false
	f.reply = `{"ref":"d2","action":"turn_off"}`
	assertControlClarification(t, f.parse(t, 200))
}

func assertControlClarification(t *testing.T, body string) {
	t.Helper()
	var got struct {
		policy.IntentResolution
		Edit *canvasEdit
	}
	if json.Unmarshal([]byte(body), &got) != nil || got.Status != "answer" || got.Edit != nil || len(got.Actions) != 0 ||
		got.ConfirmationToken != "" || !strings.Contains(got.Reply, "未执行") {
		t.Fatalf("expected a clarification without an action or confirmation token, got %s", body)
	}
}

func TestControlIntentDotTarget(t *testing.T) {
	power := []control.CapabilitySpec{{Key: "on", Type: "bool", Writable: true}}
	j := inferenceJob{
		in: inferenceInput{Mode: "dot", Inventory: true, Prompt: "请关书房台灯"},
		data: agentDashboard{
			Tools: agentTools{Enabled: true, Inventory: true, Dot: true, Control: true},
			Items: []agentItem{
				{ID: uuid.New(), Kind: "device", Name: "夜读", Room: "书房", TypeKey: "desk_lamp", TypeName: "智能台灯", controls: power},
				{ID: uuid.New(), Kind: "device", Name: "书房主灯", Room: "书房", TypeKey: "ceiling_light", TypeName: "吸顶灯", controls: power},
				{ID: uuid.New(), Kind: "device", Name: "夜读", Room: "客厅", TypeKey: "desk_lamp", TypeName: "智能台灯", controls: power},
			},
		},
	}
	for _, bad := range []string{
		`{"tool":"switch","index":2,"on":false}`,
		`{"tool":"switch","index":3,"on":false}`,
	} {
		got, observation, err := j.interpret(json.RawMessage(bad))
		if err != nil || observation != nil || got.Tool != "reply" || got.ItemID != "" || got.On != nil ||
			got.Capability != "" || got.Value != nil || !strings.Contains(got.Text, "未执行") {
			t.Errorf("%s: expected clarification, got %+v %v", bad, got, err)
		}
	}
	got, _, err := j.interpret(json.RawMessage(`{"tool":"switch","index":1,"on":false}`))
	if err != nil || got.Tool != "switch" || got.ItemID != j.data.Items[0].ID.String() || got.On == nil || *got.On {
		t.Fatalf("lost correct proposal: %+v %v", got, err)
	}
	j.in.Prompt = "关夜读"
	j.data.Items[1].Name, j.data.Items[1].TypeKey = "午休", "desk_lamp"
	for index, want := range map[string]string{"1": "switch", "2": "reply"} {
		got, _, err = j.interpret(json.RawMessage(`{"tool":"switch","index":` + index + `,"on":false}`))
		if err != nil || got.Tool != want {
			t.Errorf("custom device name, item %s: got %+v %v", index, got, err)
		}
	}
}

func TestControlNamedRoomRequiresLocation(t *testing.T) {
	unplaced := policy.DeviceSnapshot{Name: "台灯", TypeKey: "desk_lamp"}
	study := policy.DeviceSnapshot{Name: "夜读", RoomName: "书房", TypeKey: "desk_lamp"}
	items := []policy.DeviceSnapshot{study, unplaced}
	if !controlTargetConflict("书房的台灯关一下", items, unplaced) {
		t.Fatal("a matching device class cannot satisfy a room constraint without a location")
	}
	if controlTargetConflict("书房的台灯关一下", items, study) {
		t.Fatal("valid room and type must remain usable")
	}
	door := policy.DeviceSnapshot{Name: "玄关灯", TypeKey: "ceiling_light"}
	if controlTargetConflict("关玄关灯", []policy.DeviceSnapshot{door}, door) {
		t.Fatal("a room-like name must remain usable when there is no such area")
	}
}

func TestControlIntentSharedLampNames(t *testing.T) {
	// The editor and ref-based chat can see several identical labels.
	// A requested integration must win even over an exact label.
	visible := map[string]policy.DeviceSnapshot{}
	for _, kind := range []string{"desk_lamp", "mijia_desk_lamp", "homekit_desk_lamp"} {
		visible[kind] = policy.DeviceSnapshot{TypeKey: kind, Name: "台灯", RoomName: "书房"}
	}
	for prompt, want := range map[string]string{
		"关闭书房的模拟台灯":        "desk_lamp",
		"关闭书房的米家台灯":        "mijia_desk_lamp",
		"关闭书房的 HomeKit 台灯": "homekit_desk_lamp",
	} {
		for kind, target := range visible {
			feedback := chatControlFeedback(prompt, visible, target, "on", false)
			if (feedback == "") != (kind == want) {
				t.Errorf("%s, %s: %q", prompt, kind, feedback)
			}
		}
	}
}

func TestControlIntentAssistantSettings(t *testing.T) {
	f := newHarnessFixture(t)
	delete(f.input, "focusItem")
	f.input["canvas"] = json.RawMessage(`{"rooms":[],"walls":[],"items":[{"name":"客厅空调","key":"ac","type":"空调","room":"客厅"}]}`)
	f.reply = `{"edit":{"op":"control","item":1,"capability":"on","value":true}}`
	for _, s := range []string{"帮我关掉客厅空调", "客厅空调是打开的吗", "你好", "空调已经打开了", "请取消开空调"} {
		f.input["utterance"] = s
		assertControlClarification(t, f.parse(t, 200))
	}
	f.input["utterance"] = "客厅空调设为 26.5 ℃"
	f.reply = `{"edit":{"op":"control","item":1,"capability":"target_temp","value":26}}`
	assertControlClarification(t, f.parse(t, 200))
	f.reply = `{"edit":{"op":"control","item":1,"capability":"target_temp","value":26.5}}`
	if got := f.parse(t, 200); !strings.Contains(got, `"value":26.5`) {
		t.Fatal(got)
	}
	delete(f.input, "canvas")
	f.input["fullEditor"] = false
	f.reply = `{"ref":"d1","action":"set_temp","value":24}`
	assertControlClarification(t, f.parse(t, 200))
	f.input["utterance"] = "打开客厅空调"
	f.reply = `{"ref":"d1","action":"turn_off"}`
	assertControlClarification(t, f.parse(t, 200))
	f.input["utterance"] = "把它关了"
	if got := f.parse(t, 200); !strings.Contains(got, `"status":"confirm"`) {
		t.Fatal(got)
	}
}

func TestControlIntentDotSettings(t *testing.T) {
	var controls []control.CapabilitySpec
	if err := json.Unmarshal([]byte(`[
		{"key":"on","type":"bool","writable":true},
		{"key":"mode","type":"enum","options":[{"value":"cool"},{"value":"heat"},{"value":"fan"}],"writable":true},
		{"key":"speed","type":"enum","options":[{"value":"high"},{"value":"low"}],"writable":true},
		{"key":"brightness","type":"number","writable":true,"min":1,"max":100},
		{"key":"color_temp","type":"number","writable":true},
		{"key":"position","type":"number","writable":true},
		{"key":"volume","type":"number","writable":true}
	]`), &controls); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		prompt, kind, name, setting string
		allowed                     bool
	}{
		{"我想知道书房的台灯是打开的吗", "desk_lamp", "书灯", `"on":true`, false},
		{"台灯处于打开状态吗", "desk_lamp", "书灯", `"on":true`, false},
		{"你好，今天过得怎么样", "desk_lamp", "书灯", `"on":true`, false},
		{"谁开发了你", "desk_lamp", "书灯", `"on":true`, false},
		{"开始聊天吧", "desk_lamp", "书灯", `"on":true`, false},
		{"关于书房灯，我想了解一下", "desk_lamp", "书灯", `"on":false`, false},
		{"现在书灯打开了", "desk_lamp", "书灯", `"on":true`, false},
		{"算了吧", "desk_lamp", "书灯", `"on":false`, false},
		{"书房灯已经打开了", "desk_lamp", "书灯", `"on":true`, false},
		{"取消打开书房灯", "desk_lamp", "书灯", `"on":true`, false},
		{"把它关了", "desk_lamp", "书灯", `"on":true`, false},
		{"把它关了", "desk_lamp", "书灯", `"on":false`, true},
		{"能不能帮我打开书房灯", "desk_lamp", "书灯", `"on":true`, true},
		{"能不能打开书房灯", "desk_lamp", "书灯", `"on":true`, true},
		{"帮我把刚才的台灯关了", "desk_lamp", "书灯", `"on":false`, true},
		{"关书灯", "desk_lamp", "书灯", `"on":false`, true},
		{"打开空调制冷模式", "ac", "冷气", `"on":true`, false},
		{"把空调调成制冷", "ac", "冷气", `"capability":"mode","value":"heat"`, false},
		{"把空调调成制冷", "ac", "冷气", `"capability":"mode","value":"cool"`, true},
		{"空调切换到制热模式", "ac", "冷气", `"capability":"mode","value":"cool"`, false},
		{"空调切换到制热模式", "ac", "冷气", `"capability":"mode","value":"heat"`, true},
		{"空调从制热调成制冷", "ac", "冷气", `"capability":"mode","value":"cool"`, true},
		{"空调从制热调成制冷", "ac", "冷气", `"capability":"mode","value":"heat"`, false},
		{"空调切换到送风模式", "ac", "冷气", `"capability":"mode","value":"heat"`, false},
		{"关掉书房的模拟台灯", "mijia_desk_lamp", "护眼", `"on":false`, false},
		{"关掉书房的模拟台灯", "desk_lamp", "夜读", `"on":false`, true},
		{"关掉书房的仿真台灯", "homekit_desk_lamp", "护眼", `"on":false`, false},
		{"关掉书房的普通台灯", "mijia_desk_lamp", "台灯", `"on":false`, false},
		{"关掉书房的米家台灯", "desk_lamp", "夜读", `"on":false`, false},
		{"关掉书房的米家台灯", "mijia_desk_lamp", "护眼", `"on":false`, true},
		{"关书房的米家台灯", "mijia_desk_lamp", "护眼", `"on":false`, true},
		{"开模拟台灯", "desk_lamp", "夜读", `"on":true`, true},
		{"关掉书房的米家台灯", "homekit_desk_lamp", "护眼", `"on":false`, false},
		{"关掉书房的 HomeKit 台灯", "mijia_desk_lamp", "护眼", `"on":false`, false},
		{"关掉书房的 HomeKit 台灯", "homekit_desk_lamp", "护眼", `"on":false`, true},
		{"关掉书房的台灯", "mijia_desk_lamp", "护眼", `"on":false`, true},
		{"开空调", "ac", "冷气", `"on":true`, true},
		{"风扇调速", "fan", "微风", `"capability":"speed","value":"high"`, true},
		{"把风扇调到高速", "fan", "微风", `"capability":"speed","value":"low"`, false},
		{"把风扇调快一点", "fan", "微风", `"on":true`, false},
		{"turn off the lamp", "desk_lamp", "书灯", `"on":true`, false},
		{"暗一点", "desk_lamp", "书灯", `"capability":"brightness","value":35`, true},
		{"亮点儿", "desk_lamp", "书灯", `"capability":"brightness","value":45`, true},
		{"亮点儿", "desk_lamp", "书灯", `"on":true`, false},
		{"把灯亮度设置为百分之六十", "desk_lamp", "书灯", `"capability":"brightness","value":50`, false},
		{"把灯亮度设置为百分之六十", "desk_lamp", "书灯", `"capability":"brightness","value":60`, true},
		{"灯亮度为 50", "desk_lamp", "书灯", `"capability":"brightness","value":65`, false},
		{"把亮度调到最大", "desk_lamp", "书灯", `"capability":"brightness","value":90`, false},
		{"把亮度调到最小", "desk_lamp", "书灯", `"capability":"brightness","value":50`, false},
		{"把亮度调到最小", "desk_lamp", "书灯", `"capability":"brightness","value":1`, true},
		{"请关书房台灯", "desk_lamp", "书灯", `"on":true`, false},
		{"关掉书房台灯", "ceiling_light", "主灯", `"on":false`, false},
		{"打开客厅台灯", "desk_lamp", "书灯", `"on":true`, false},
		{"关灯", "mijia_desk_lamp", "夜读", `"on":false`, true},
		{"关掉玄关灯", "desk_lamp", "玄关灯", `"on":false`, true},
		{"打开风扇", "fan", "微风", `"capability":"speed","value":"high"`, false},
		{"风扇风速调高", "fan", "微风", `"on":true`, false},
		{"把风扇开到高速", "fan", "微风", `"capability":"speed","value":"high"`, true},
		{"把风扇调到3档", "fan", "微风", `"capability":"speed","value":"high"`, true},
		{"帮我把风扇打开", "fan", "微风", `"on":true`, true},
		{"现在温度高，打开风扇", "fan", "微风", `"on":true`, true},
		{"把书房2号灯的亮度设为３５％", "desk_lamp", "2号灯", `"capability":"brightness","value":2`, false},
		{"把书房2号灯的亮度设为３５％", "desk_lamp", "2号灯", `"capability":"brightness","value":35`, true},
		{"把台灯调到35%", "desk_lamp", "书灯", `"on":true`, false},
		{"台灯 35％", "desk_lamp", "书灯", `"capability":"brightness","value":55`, false},
		{"书房的台灯开到40", "desk_lamp", "书灯", `"capability":"brightness","value":40`, true},
		{"现在亮度30%，调到55%", "desk_lamp", "书灯", `"capability":"brightness","value":30`, false},
		{"现在亮度30%，调到55%", "desk_lamp", "书灯", `"capability":"brightness","value":55`, true},
		{"台灯亮度 35%", "desk_lamp", "书灯", `"capability":"color_temp","value":3500`, false},
		{"台灯色温设为 4000K", "desk_lamp", "书灯", `"capability":"color_temp","value":4500`, false},
		{"把音量调到20", "smart_tv", "大屏幕", `"capability":"volume","value":40`, false},
		{"窗帘拉开到30%", "curtain", "纱帘", `"capability":"position","value":30`, true},
		{"把窗帘全部打开", "curtain", "纱帘", `"capability":"position","value":20`, false},
		{"关上窗帘", "curtain", "纱帘", `"capability":"position","value":100`, false},
		{"把它调暗一点", "desk_lamp", "书灯", `"capability":"brightness","value":55`, true},
		{"再把亮度降低10%", "desk_lamp", "书灯", `"capability":"brightness","value":45`, true},
		{"房间有点闷", "fan", "微风", `"on":true`, false},
	} {
		t.Run(c.prompt, func(t *testing.T) {
			item := agentItem{ID: uuid.New(), Kind: "device", Name: c.name, TypeKey: c.kind, Room: "书房", controls: controls}
			j := inferenceJob{
				in: inferenceInput{Mode: "dot", Inventory: true, Prompt: c.prompt},
				data: agentDashboard{
					Tools: agentTools{Enabled: true, Inventory: true, Dot: true, Control: true},
					Items: []agentItem{item},
				},
			}
			got, feedback, err := j.interpret(json.RawMessage(`{"tool":"switch","index":1,` + c.setting + `}`))
			if err != nil || feedback != nil {
				t.Fatalf("unexpected error or retry: %v %v", err, feedback)
			}
			if c.allowed {
				if got.Tool != "switch" || got.ItemID != item.ID.String() {
					t.Fatalf("expected unchanged proposal, got %+v", got)
				}
			} else if got.Tool != "reply" || got.ItemID != "" || got.On != nil || got.Value != nil || got.Capability != "" || !strings.Contains(got.Text, "未执行") {
				t.Fatalf("expected only clarification, got %+v", got)
			}
		})
	}
}
