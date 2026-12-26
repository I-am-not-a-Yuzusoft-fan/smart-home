package policy

import (
	"testing"
)

func floatPtr(v float64) *float64 { return &v }

func sampleDevices() []DeviceSnapshot {
	return []DeviceSnapshot{
		{
			ID: "d-light-living", Name: "客厅主灯", TypeKey: "ceiling_light", TypeName: "吸顶灯", RoomName: "客厅",
			Capabilities: []CapabilitySpec{
				{Key: "on", Name: "开关", Type: "bool", Writable: true},
				{Key: "brightness", Name: "亮度", Type: "number", Unit: "%", Min: floatPtr(0), Max: floatPtr(100), Writable: true},
			},
		},
		{
			ID: "d-lamp-bed", Name: "卧室床头灯", TypeKey: "lamp", TypeName: "床头灯", RoomName: "卧室",
			Capabilities: []CapabilitySpec{
				{Key: "on", Name: "开关", Type: "bool", Writable: true},
				{Key: "brightness", Name: "亮度", Type: "number", Unit: "%", Min: floatPtr(0), Max: floatPtr(100), Writable: true},
			},
		},
		{
			ID: "d-ac-living", Name: "客厅空调", TypeKey: "ac", TypeName: "空调", RoomName: "客厅",
			Capabilities: []CapabilitySpec{
				{Key: "on", Name: "开关", Type: "bool", Writable: true},
				{Key: "target_temp", Name: "目标温度", Type: "number", Unit: "℃", Min: floatPtr(16), Max: floatPtr(30), Writable: true},
			},
		},
		{
			ID: "d-curtain-living", Name: "客厅窗帘", TypeKey: "curtain", TypeName: "窗帘", RoomName: "客厅",
			Capabilities: []CapabilitySpec{
				{Key: "position", Name: "开合度", Type: "number", Unit: "%", Min: floatPtr(0), Max: floatPtr(100), Writable: true},
			},
		},
	}
}

func TestKeywordParseAndResolve(t *testing.T) {
	devs := sampleDevices()

	// FR-8.1 / FR-8.2: 正常空调设温
	p, ok := KeywordParse("把客厅空调调到 26 度")
	if !ok {
		t.Fatalf("expected KeywordParse to succeed")
	}
	res := ResolveIntent(p, "keyword-fallback", devs, SessionContext{})
	if res.Status != "confirm" || len(res.Actions) != 1 || res.Actions[0].Value != 26.0 {
		t.Fatalf("unexpected resolution: %+v", res)
	}

	// FR-8.4: 白名单拒绝未定义设备
	p, _ = KeywordParse("打开火星激光炮")
	res = ResolveIntent(p, "keyword-fallback", devs, SessionContext{})
	if res.Status != "rejected" || res.Emotion != EmotionDispleased {
		t.Fatalf("expected whitelist rejection, got %+v", res)
	}

	// FR-8.5 类 1: 参数越界拒绝
	p, _ = KeywordParse("把客厅空调调到 38 度")
	res = ResolveIntent(p, "keyword-fallback", devs, SessionContext{})
	if res.Status != "rejected" || !res.HighRisk {
		t.Fatalf("expected out-of-range rejection, got %+v", res)
	}

	// FR-8.5 类 2: 批量 >= 3 台触发高危二次确认
	p, _ = KeywordParse("关闭全部设备")
	res = ResolveIntent(p, "keyword-fallback", devs, SessionContext{})
	if res.Status != "confirm" || !res.HighRisk || len(res.Actions) < 3 {
		t.Fatalf("expected high-risk batch confirmation, got %+v", res)
	}

	// FR-8.5 类 3: 删除/清空类高危
	p, _ = KeywordParse("删除所有场景")
	res = ResolveIntent(p, "keyword-fallback", devs, SessionContext{})
	if !res.HighRisk || res.Emotion != EmotionSurprised {
		t.Fatalf("expected delete high-risk, got %+v", res)
	}

	// FR-8.6: 多灯歧义反问
	p, _ = KeywordParse("开灯")
	res = ResolveIntent(p, "keyword-fallback", devs, SessionContext{})
	if res.Status != "clarify" || len(res.ClarifyOptions) != 2 || res.Emotion != EmotionConfused {
		t.Fatalf("expected ambiguity clarify with 2 lights, got %+v", res)
	}

	// FR-9.2: 指代消解「它」
	p, _ = KeywordParse("把它调暗")
	res = ResolveIntent(p, "keyword-fallback", devs, SessionContext{LastItemID: "d-light-living", LastRoomName: "客厅"})
	if res.Status != "confirm" || len(res.Actions) != 1 || res.Actions[0].ItemID != "d-light-living" || res.Actions[0].CapabilityKey != "brightness" {
		t.Fatalf("expected coreference resolution to d-light-living brightness, got %+v", res)
	}

	// FR-9.2: 指代消解「这个房间」
	p, _ = KeywordParse("关掉这个房间的空调")
	res = ResolveIntent(p, "keyword-fallback", devs, SessionContext{LastRoomName: "客厅"})
	if res.Status != "confirm" || len(res.Actions) != 1 || res.Actions[0].ItemID != "d-ac-living" {
		t.Fatalf("expected room coreference to d-ac-living, got %+v", res)
	}
}

func TestDesktopRequest(t *testing.T) {
	for _, text := range []string{"帮我打开电脑上的微信", "删除全部文件夹", "启动PowerShell", "打开浏览器"} {
		if !IsDesktopRequest(text) {
			t.Errorf("应拒绝 %s", text)
		}
	}
	for _, text := range []string{"打开书房电脑插座", "打开电脑桌面台灯", "关闭卧室主灯"} {
		if IsDesktopRequest(text) {
			t.Errorf("家居设备应继续进入白名单解析: %s", text)
		}
	}
}

func TestButlerNumericControls(t *testing.T) {
	devices := append(sampleDevices(), DeviceSnapshot{ID: "tv", Name: "客厅电视", RoomName: "客厅", Capabilities: []CapabilitySpec{
		{Key: "volume", Name: "音量", Writable: true, Type: "number", Min: floatPtr(0), Max: floatPtr(100), Step: floatPtr(2), Unit: "%"},
	}})
	for _, tc := range []struct {
		text, key string
		value     float64
	}{
		{"把客厅电视音量调到32%", "volume", 32},
		{"电视静音", "volume", 0},
		{"把客厅主灯调到70%", "brightness", 70},
	} {
		intent, ok := KeywordParse(tc.text)
		result := ResolveIntent(intent, "keyword-fallback", devices, SessionContext{})
		if !ok || result.Status != "confirm" || len(result.Actions) != 1 || result.Actions[0].CapabilityKey != tc.key || result.Actions[0].Value != tc.value || result.Actions[0].Max == nil {
			t.Errorf("%s: %+v", tc.text, result)
		}
	}
	for _, text := range []string{"客厅电视音量调到120%", "客厅电视亮度调到50%"} {
		intent, _ := KeywordParse(text)
		if res := ResolveIntent(intent, "keyword-fallback", devices, SessionContext{}); res.Status != "rejected" || len(res.Actions) != 0 {
			t.Errorf("must reject: %s", text)
		}
	}
}
