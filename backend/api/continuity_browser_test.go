package api_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

func TestLongTranscriptBrowser(t *testing.T) {
	if os.Getenv("RUN_AGENT_BROWSER") != "1" {
		t.Skip("requires local browser and frontend build")
	}
	a := agentSetup(t, "latest")
	a.withModel(t, func(body string) string {
		if strings.Contains(body, "家庭管家 Dot") {
			if strings.Contains(body, "长窗口") && (!strings.Contains(body, "点点0000") || !strings.Contains(body, "点点1535") || strings.Contains(body, "助手0000")) {
				t.Error("lost or crossed Dot sessions")
			}
			return `{"tool":"reply","text":"接着说。"}`
		}
		if strings.Contains(body, "长窗口") && (!strings.Contains(body, "助手0000") || !strings.Contains(body, "助手1535") || strings.Contains(body, "点点0000")) {
			t.Error("lost or crossed Agent sessions")
		}
		return `{"reply":"接着说。"}`
	})
	a.startBrowserDevices(t)
	a.lamp(t)
	a.call(t, "PUT", "/api/agent/tools", dotRoutineGrant, 200)
	server := httptest.NewServer(a.srv)
	defer server.Close()
	payload, _ := json.Marshal(map[string]string{"url": server.URL, "name": a.cookie.Name, "value": a.cookie.Value, "flow": "long"})
	runAgentScript(t, payload, "scripts/check_household_chat.py")
}

// Exercise the real SPA, database, approval endpoints and scheduler. Only
// model responses and the electrical devices are simulated. Never use a
// production URL, user credentials, or a provider key in this fixture.
func TestConversationContinuityBrowser(t *testing.T) {
	if os.Getenv("RUN_AGENT_BROWSER") != "1" {
		t.Skip("requires local browser and frontend build")
	}
	a := agentSetup(t, "latest")
	a.withModel(t, func(body string) string {
		var chat struct{ Messages []struct{ Content string } }
		if json.Unmarshal([]byte(body), &chat) != nil || len(chat.Messages) < 2 {
			t.Error("missing messages")
			return ""
		}
		system := chat.Messages[0].Content
		prompt := chat.Messages[len(chat.Messages)-1].Content
		if strings.Contains(system, "家庭管家 Dot") {
			var task struct {
				Prompt    string
				History   []string
				Inventory []struct {
					Index int
					Name  string
				}
				ClockReference struct{ Clock string }
			}
			if json.Unmarshal([]byte(prompt), &task) != nil {
				t.Error("missing task")
				return ""
			}
			switch {
			case strings.Contains(task.Prompt, "分钟后关闭客厅主灯"):
				for _, item := range task.Inventory {
					if item.Name == "客厅主灯" && task.ClockReference.Clock != "" {
						return fmt.Sprintf(`{"tool":"routine","routine":{"title":"关闭客厅主灯","actions":[{"index":%d,"on":false}]}}`, item.Index)
					}
				}
				t.Error("no clock or target")
			case task.Prompt == "继续说说那件事":
				if len(task.History) < 8 || !strings.Contains(task.History[0], "雾蓝色") || strings.Contains(prompt, "琥珀色") {
					t.Error("Dot history incomplete or merged")
				}
				return `{"tool":"reply","text":"你提到了雾蓝色。"}`
			case task.Prompt == "核对异常模拟":
				if strings.Contains(system, "上一步没有调用成功") {
					return `{"tool":"reply","text":"这次没有更改，想查哪个房间的设备？"}`
				}
				return `{"tool":"bad_output","value":1}`
			}
			return `{"tool":"reply","text":"我了解了。"}`
		}
		if strings.Contains(system, "本轮仅解释工具反馈") {
			return `{"reply":"净化器不能摆上桌面，可以放到书桌旁边。"}`
		}
		_, data, _ := strings.Cut(system, "\ncanvas=")
		var canvas struct {
			Items []struct {
				Name  string
				Index int
			}
		}
		_ = json.NewDecoder(strings.NewReader(data)).Decode(&canvas)
		index := func(name string) int {
			for _, v := range canvas.Items {
				if v.Name == name {
					return v.Index
				}
			}
			t.Errorf("no %s in viewport", name)
			return 0
		}
		switch prompt {
		case "继续聊配色":
			if !strings.Contains(body, "琥珀色") || strings.Contains(body, "已由新指令替代") {
				t.Error("history lost or falsely invalidated")
			}
			return `{"reply":"之前聊的是琥珀色。"}`
		case "把书房的空气净化器放在书桌上":
			return fmt.Sprintf(`{"edit":{"op":"moveItem","item":%d,"onto":%d}}`, index("空气净化器"), index("书桌"))
		case "那就放在书桌的左侧":
			return fmt.Sprintf(`{"edit":{"op":"moveItem","item":%d,"near":%d,"relation":"left","onFloor":true}}`, index("空气净化器"), index("书桌"))
		case "开启":
			return `{"reply":"我先核对一下。"}`
		case "调到一半":
			return `{"reply":"我来核对调节范围。"}`
		case "十分钟后开启客厅主灯":
			return fmt.Sprintf(`{"edit":{"op":"control","item":%d,"capability":"on","value":true}}`, index("客厅主灯"))
		}
		return `{"reply":"继续说吧。"}`
	})
	a.startBrowserDevices(t)
	a.conversationFixture(t)
	a.spatialFixture(t)
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"inventory":true,"dot":true,"trace":true,"import":true}`, 200)
	a.fixture(t, `INSERT INTO capability_state(item_id,capability_key,value,source,updated_at)
 SELECT id,'on',to_jsonb(name!='空气净化器'),'manual',now() FROM item WHERE household_id=$1 AND name IN ('书房台灯','客厅主灯','空气净化器')
 ON CONFLICT (item_id,capability_key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`, a.home)
	a.fixture(t, `INSERT INTO capability_state(item_id,capability_key,value,source,updated_at)
 SELECT id,'brightness','50'::jsonb,'manual',now() FROM item WHERE household_id=$1 AND name='书房台灯'
 ON CONFLICT (item_id,capability_key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`, a.home)
	server := httptest.NewServer(a.srv)
	defer server.Close()
	payload, _ := json.Marshal(map[string]string{"url": server.URL, "name": a.cookie.Name, "value": a.cookie.Value, "flow": "continuity"})
	// Query the scheduler during this independent test only. Do not advance
	// the clock or modify the published schedule to force a pass.
	ctx, stop := context.WithCancel(t.Context())
	done := make(chan struct{})
	defer func() { stop(); <-done }()
	go func() {
		defer close(done)
		tick := time.NewTicker(2 * time.Second)
		defer tick.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
				if err := a.server.RunDotSchedules(ctx); err != nil && ctx.Err() == nil {
					t.Errorf("scheduled jobs: %v", err)
					return
				}
			}
		}
	}()
	runAgentScript(t, payload, "scripts/check_household_chat.py")
	var count int
	if err := a.pool.QueryRow(ctx, `SELECT count(*) FROM command_log WHERE household_id=$1 AND status='ok'`, a.home).Scan(&count); err != nil || count != 2 {
		t.Fatalf("expected the confirmed dimmer and one schedule only, count=%d err=%v", count, err)
	}
}
