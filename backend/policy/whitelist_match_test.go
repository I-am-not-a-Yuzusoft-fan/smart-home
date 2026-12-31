package policy

import "testing"

func TestFuzzyWhitelistMatching(t *testing.T) {
	devices := []DeviceSnapshot{
		{
			ID: "d-mijia", Name: "台灯", TypeKey: "mijia_desk_lamp", TypeName: "米家智能台灯", RoomName: "书房",
			Capabilities: []CapabilitySpec{
				{Key: "on", Name: "开关", Type: "bool", Writable: true},
				{Key: "brightness", Name: "亮度", Type: "number", Unit: "%", Min: floatPtr(1), Max: floatPtr(100), Writable: true},
			},
		},
		{
			ID: "d-hk", Name: "HomeKit 台灯", TypeKey: "homekit_desk_lamp", TypeName: "HomeKit 台灯", RoomName: "主卧",
			Capabilities: []CapabilitySpec{
				{Key: "on", Name: "开关", Type: "bool", Writable: true},
			},
		},
		{
			ID: "d-ac", Name: "客厅空调", TypeKey: "ac", TypeName: "空调", RoomName: "客厅",
			Capabilities: []CapabilitySpec{
				{Key: "on", Name: "开关", Type: "bool", Writable: true},
				{Key: "target_temp", Name: "目标温度", Type: "number", Unit: "℃", Min: floatPtr(16), Max: floatPtr(30), Writable: true},
			},
		},
		{
			ID: "d-bath", Name: "浴霸灯", TypeKey: "ceiling_light", TypeName: "吸顶灯", RoomName: "卫生间",
			Capabilities: []CapabilitySpec{
				{Key: "on", Name: "开关", Type: "bool", Writable: true},
			},
		},
	}

	cases := []struct {
		name    string
		room    string
		device  string
		wantID  string
		wantLen int
	}{
		{"去修饰词匹配米家台灯", "书房", "米家台灯", "d-mijia", 1},
		{"忽略大小写与空格匹配HomeKit台灯", "", "homekit台灯", "d-hk", 1},
		{"顺序子序列匹配米台灯", "", "米台灯", "d-mijia", 1},
		{"单字错别字容错匹配客厅空调", "", "客厅空雕", "d-ac", 1},
		{"房间同义词卧室匹配主卧", "卧室", "台灯", "d-hk", 1},
		{"房间同义词洗手间匹配卫生间", "洗手间", "灯", "d-bath", 1},
		{"类别同义词冷气匹配空调", "客厅", "冷气", "d-ac", 1},
		{"全名拼写包含房间名", "", "书房米家台灯", "d-mijia", 1},
		{"无关设备严格拒绝", "", "火星激光炮", "", 0},
		{"不存在的太空设备严格拒绝", "客厅", "量子冰箱", "", 0},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := MatchDevices(devices, tc.room, tc.device, false)
			if len(got) != tc.wantLen {
				t.Fatalf("MatchDevices(%q, %q) got %d matches (%+v), want %d", tc.room, tc.device, len(got), got, tc.wantLen)
			}
			if tc.wantID != "" && got[0].ID != tc.wantID {
				t.Fatalf("MatchDevices(%q, %q) got ID %s, want %s", tc.room, tc.device, got[0].ID, tc.wantID)
			}
		})
	}
}

func TestKeywordParseWithDynamicDevicesAndRooms(t *testing.T) {
	devices := []DeviceSnapshot{
		{
			ID: "d-custom", Name: "星光氛围灯", TypeKey: "desk_lamp", TypeName: "智能台灯", RoomName: "电竞房",
			Capabilities: []CapabilitySpec{
				{Key: "on", Name: "开关", Type: "bool", Writable: true},
			},
		},
	}

	intent, ok := KeywordParseWithDevices("打开电竞房的星光氛围灯", devices)
	if !ok {
		t.Fatal("expected KeywordParseWithDevices to parse dynamic room & device")
	}
	res := ResolveIntent(intent, "keyword-fallback", devices, SessionContext{})
	if res.Status != "confirm" || len(res.Actions) != 1 || res.Actions[0].ItemID != "d-custom" {
		t.Fatalf("expected confirm on d-custom, got %+v", res)
	}
}

func TestMijiaLampDoesNotMatchOtherLightsAndLLMItemIDs(t *testing.T) {
	caps := []CapabilitySpec{
		{Key: "on", Name: "开关", Type: "bool", Writable: true},
		{Key: "brightness", Name: "亮度", Type: "number", Unit: "%", Min: floatPtr(1), Max: floatPtr(100), Writable: true},
	}
	devices := []DeviceSnapshot{
		{ID: "l1", Name: "客厅主灯", TypeKey: "ceiling_light", TypeName: "吸顶灯", RoomName: "客厅", Capabilities: caps},
		{ID: "l2", Name: "主卧主灯", TypeKey: "ceiling_light", TypeName: "吸顶灯", RoomName: "主卧", Capabilities: caps},
		{ID: "l3", Name: "主卧床头灯", TypeKey: "bedside_lamp", TypeName: "床头灯", RoomName: "主卧", Capabilities: caps},
		{ID: "l4", Name: "书房台灯", TypeKey: "desk_lamp", TypeName: "智能台灯", RoomName: "书房", Capabilities: caps},
		{ID: "l5", Name: "书房灯带", TypeKey: "light_strip", TypeName: "灯带", RoomName: "书房", Capabilities: caps},
		{ID: "l6", Name: "米家智能台灯", TypeKey: "mijia_desk_lamp", TypeName: "米家智能台灯", RoomName: "客厅", Capabilities: caps},
	}

	// 本地降级说“打开米家台灯”必须只命中 l6（米家智能台灯），绝不能匹配全部 6 盏灯
	intent, ok := KeywordParseWithDevices("打开米家台灯", devices)
	if !ok {
		t.Fatal("expected KeywordParseWithDevices to parse 打开米家台灯")
	}
	res := ResolveIntent(intent, "keyword-fallback", devices, SessionContext{})
	if res.Status != "confirm" || len(res.Actions) != 1 || res.Actions[0].ItemID != "l6" {
		t.Fatalf("expected single confirm on l6 (米家智能台灯), got status=%s actions=%+v clarify=%+v", res.Status, res.Actions, res.ClarifyOptions)
	}

	// 说“打开台灯”只应命中 2 台台灯（l4、l6），不应命中吸顶灯/床头灯/灯带
	intent2, _ := KeywordParseWithDevices("打开台灯", devices)
	res2 := ResolveIntent(intent2, "keyword-fallback", devices, SessionContext{})
	if res2.Status != "clarify" || len(res2.ClarifyOptions) != 2 {
		t.Fatalf("expected clarify with 2 desk lamps, got status=%s clarify=%+v", res2.Status, res2.ClarifyOptions)
	}

	// 外部 LLM 直接返回 itemIds 时按本地白名单严格校验并直接命中
	llmRes := ResolveIntent(ParsedIntent{
		Action:  "set_brightness",
		ItemIDs: []string{"l6", "fake-hallucinated-id"},
		Params:  map[string]any{"value": 64.0},
	}, "deepseek", devices, SessionContext{})
	if llmRes.Status != "confirm" || len(llmRes.Actions) != 1 || llmRes.Actions[0].ItemID != "l6" {
		t.Fatalf("expected LLM itemIds resolution to l6 only, got %+v", llmRes)
	}
}
