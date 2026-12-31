package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	storegen "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store/gen"
)

func agentTestBuild() string {
	if os.Getenv("AGENT_ISOLATED_DIST") == "inference" {
		return "../../.cache/inference-dist"
	}
	if os.Getenv("AGENT_ISOLATED_DIST") == "dot" {
		return "../../.cache/dot-dist"
	}
	if os.Getenv("AGENT_ISOLATED_DIST") == "1" {
		return "../../.cache/agent-dist"
	}
	return "../../frontend/dist"
}

// Opt-in only. Serve a real production build and the authenticated handlers on
// short-lived loopback origins. Both households are deleted by agentSetup.
func TestAgentBrowser(t *testing.T) {
	if os.Getenv("RUN_AGENT_BROWSER") != "1" {
		t.Skip("先构建前端，并设置 RUN_AGENT_BROWSER=1")
	}
	if _, err := os.Stat(agentTestBuild() + "/index.html"); err != nil {
		t.Fatal(err)
	}
	plan, memory := agentSetup(t, "latest"), agentSetup(t, "latest")
	memory.lamp(t)
	memory.fixture(t, "INSERT INTO item(type_key,name,household_id,x,y) VALUES ('sofa','窗边沙发',$1,345.5,280)", memory.home)
	var fixtures []map[string]string
	for _, a := range []agentClient{plan, memory} {
		a.startBrowserDevices(t)
		server := httptest.NewServer(a.srv)
		t.Cleanup(server.Close)
		fixtures = append(fixtures, map[string]string{"url": server.URL, "name": a.cookie.Name, "value": a.cookie.Value})
	}
	in, err := json.Marshal(fixtures)
	if err != nil {
		t.Fatal(err)
	}
	runAgentScript(t, in, "scripts/check_agent.py")
}

func runAgentScript(t *testing.T, in []byte, script string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 160*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "python", script)
	cmd.Dir = "../.."
	cmd.Stdin = bytes.NewReader(in)
	cmd.Env = append(os.Environ(), "PYTHONUTF8=1", "PGPASSWORD=", "TEST_DATABASE_URL=")
	out, err := cmd.CombinedOutput()
	t.Log(string(out))
	if err != nil {
		t.Fatal(err)
	}
}

func (a *agentClient) startBrowserDevices(t *testing.T) {
	t.Helper()
	hub := api.NewHub(storegen.New(a.pool))
	hub.SetPool(a.pool)
	var handler *control.Handler
	a.wrapCommands = func(h api.CommandHandler) api.CommandHandler {
		handler = h.(*control.Handler)
		handler.SetBroadcaster(hub)
		return h
	}

	a.serve(t, "latest")
	a.server.SetHub(hub)
	env := control.NewSimEnvStore()
	modes := control.NewModeRunner(a.pool, handler, hub)
	modes.SetSimEnv(env)
	modes.SetYields(handler.Yields())
	modes.SetAuthorizer(a.server.Authorize)
	a.server.SetSimEnv(env)
	a.server.SetModeRunner(modes)
	a.srv = a.server.Router()

}

func TestInferenceBrowser(t *testing.T) {
	if os.Getenv("RUN_AGENT_BROWSER") != "1" {
		t.Skip("requires Edge + local build")
	}
	a := agentSetup(t, "latest")
	a.withModel(t, func(input string) string {
		switch {
		case strings.Contains(input, "你是用户的 AI 助手"):
			var chat struct{ Messages []struct{ Content string } }
			if json.Unmarshal([]byte(input), &chat) != nil || len(chat.Messages) < 2 {
				t.Error("no messages")
				return ""
			}
			prompt := chat.Messages[len(chat.Messages)-1].Content
			if strings.Contains(prompt, "只按以下新要求调整") {
				return `{"edit":{"op":"deleteOpening","wall":1,"opening":1}}`
			}
			findItem := func(name string) int {
				_, raw, ok := strings.Cut(chat.Messages[0].Content, "\ncanvas=")
				var c struct {
					Items []struct {
						Name     string
						Selected bool
					}
				}
				if !ok || json.NewDecoder(strings.NewReader(raw)).Decode(&c) != nil {
					t.Error("missing canvas")
					return 0
				}
				for i, item := range c.Items {
					if item.Name == name || name == "" && item.Selected {
						return i + 1
					}
				}
				t.Errorf("no item matching %q", name)
				return 0
			}
			switch prompt {
			case "模拟不可用":
				return ""
			case "继续上一条建议":
				if !strings.Contains(input, "读书时听轻音乐") {
					t.Error("missing previous chat")
				}
				return `{"reply":"读书时可以搭配雨声。"}`
			case "画个有茶几的客厅，5米乘4米，灯放在茶几上":
				return `{"edit":{"op":"draw","room":` + testRoom + `}}`
			case "把它往右移动20厘米":
				return fmt.Sprintf(`{"edit":{"op":"moveItem","item":%d,"dx":20}}`, findItem(""))
			case "把茶几转九十度":
				return fmt.Sprintf(`{"edit":{"op":"updateItem","item":%d,"rotation":90}}`, findItem("茶几"))
			case "复制茶几到右边":
				return fmt.Sprintf(`{"edit":{"op":"selection","action":"copy","items":[%d],"dx":120}}`, findItem("茶几"))
			case "在屋外画一面墙":
				return `{"edit":{"op":"addWall","ax":650,"ay":10,"bx":650,"by":300,"thickness":16}}`
			case "窗宽改为90厘米":
				return `{"edit":{"op":"updateOpening","wall":1,"opening":1,"width":90}}`
			case "删除整个客厅":
				return `{"edit":{"op":"deleteRoom","roomIndex":1}}`
			case "删除第一面墙":
				return `{"edit":{"op":"deleteWall","wall":1}}`
			case "把第一面墙加厚到18厘米":
				return `{"edit":{"op":"updateWall","wall":1,"thickness":18}}`
			case "在第一面墙开窗":
				return `{"edit":{"op":"addOpening","wall":1,"kind":"window","width":80,"offset":100}}`
			case "删除刚才的窗户":
				return `{"edit":{"op":"deleteOpening","wall":1,"opening":1}}`
			case "把客厅改名为起居室":
				return `{"edit":{"op":"renameRoom","roomIndex":1,"name":"起居室","kind":"living"}}`
			case "加一张沙发":
				return `{"edit":{"op":"addItem","name":"新沙发","typeKey":"sofa","x":250,"y":320}}`
			case "删除第一件家具":
				return `{"edit":{"op":"deleteItem","item":1}}`
			case "打开小灯":
				return fmt.Sprintf(`{"edit":{"op":"control","item":%d,"capability":"on","value":true}}`, findItem("小灯"))
			default:
				return `{"reply":"读书时听轻音乐。"}`
			}
		case strings.Contains(input, "data:image/jpeg;base64,"):
			if strings.Contains(input, "请按图纸绘制户型，核对门窗与比例。") {
				return misalignedVisionPlan
			}
			return `{"tool":"layout","room":` + testRoom + `,"text":"已经核对缩略图"}`
		}
		var chat struct{ Messages []struct{ Content string } }
		var task struct{ Prompt string }
		if json.Unmarshal([]byte(input), &chat) != nil || len(chat.Messages) != 2 || json.Unmarshal([]byte(chat.Messages[1].Content), &task) != nil {
			t.Error("bad Dot prompt")
			return ""
		}
		switch {
		case strings.Contains(task.Prompt, "测试停止请求"):
			time.Sleep(1600 * time.Millisecond)
			return `{"tool":"reply","text":"过期回复不应展示"}`
		case strings.Contains(task.Prompt, "再说明一下上个问题"):
			if !strings.Contains(input, "阅读偏好是暖光") || !strings.Contains(input, "光线建议") {
				t.Error("lost session context")
			}
			return `{"tool":"reply","text":"暖光阅读时也需要足够的照度。"}`
		case strings.Contains(task.Prompt, "把小灯亮度改成65"):
			return `{"tool":"switch","index":1,"capability":"brightness","value":65}`
		case strings.Contains(task.Prompt, "光线建议"):
			return `{"tool":"reply","text":"阅读偏好是暖光。"}`
		case task.Prompt == "把刚才的改到，呃……":
			if !strings.Contains(chat.Messages[1].Content, `"editingRoutine"`) || !strings.Contains(chat.Messages[1].Content, `"tools":["reply"]`) {
				t.Error("a partial edit must ask for the missing detail, with no write tools")
			}
			return `{"tool":"reply","text":"回家流程要改到几点？"}`
		case strings.Contains(task.Prompt, "把刚才的改到") || strings.Contains(task.Prompt, "还是改到") || task.Prompt == "嗯，那就晚上八点吧":
			if !strings.Contains(chat.Messages[1].Content, `"editingRoutine"`) || !strings.Contains(chat.Messages[1].Content, `"minute":1080`) || strings.Contains(chat.Messages[1].Content, `"editingRoutineId"`) || strings.Contains(chat.Messages[1].Content, `"switch"`) {
				t.Error("expected one restricted revision, no ID and no immediate control")
			}
			on := true
			if task.Prompt == "嗯，那就晚上八点吧" && !strings.Contains(input, "回家流程要改到几点") {
				t.Error("lost the last clarification after switching views")
			}
			if strings.Contains(task.Prompt, "九点") {
				on = false
			}
			return fmt.Sprintf(`{"tool":"routine","routine":{"title":"模型擅自改名","repeat":"weekdays","actions":[{"index":1,"on":%t,"minute":1200}]},"text":"模型虚构已发布"}`, on)
		case strings.Contains(task.Prompt, "厨房的灯"):
			return `{"tool":"routine","routine":{"title":"厨房关灯","repeat":"daily","actions":[{"index":1,"on":false,"minute":545}]},"text":"模型虚构已发布"}`
		case strings.Contains(task.Prompt, "帮我配置一套5回家流程") || task.Prompt == "改成工作日六点":
			repeat, minute := "daily", 1020
			if strings.Contains(task.Prompt, "改成工作日六点") {
				if !strings.Contains(chat.Messages[1].Content, `"editingRoutine"`) || strings.Contains(input, "editingPreview") || strings.Contains(input, `"switch"`) {
					t.Error("preview revision should use only the authorized prior steps")
				}
				repeat, minute = "weekdays", 1080
			}
			return fmt.Sprintf(`{"tool":"routine","routine":{"title":"回家流程","repeat":"%s","actions":[{"index":1,"on":true,"minute":%d}]},"text":"使用现有灯具，时间按下午估算。" }`, repeat, minute)
		case strings.Contains(task.Prompt, "出门"):
			return `{"tool":"remind","text":"带上钥匙","minute":510}`
		default:
			return `{"tool":"reply","text":"已收到问题"}`
		}
	})
	a.startBrowserDevices(t)
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"inventory":true,"memory":true,"reminders":true,"dot":true,"control":true,"trace":true,"import":true}`, 200)
	server := httptest.NewServer(a.srv)
	defer server.Close()
	data, err := json.Marshal(map[string]string{"url": server.URL, "name": a.cookie.Name, "value": a.cookie.Value})
	if err != nil {
		t.Fatal(err)
	}
	runAgentScript(t, data, "scripts/check_inference.py")
}

// Recorded geometry from the first Flash response for one-bed-45.png.
// The model reversed a plain wall, divided an open zone and placed the
// kitchen wall too low. The original image stays in the browser.
const misalignedVisionPlan = `{"tool":"layout","walls":[
  {"ax":0,"ay":0,"bx":660,"by":0,"thickness":12,"openings":[{"kind":"window","offset":95,"width":150},{"kind":"window","offset":480,"width":150}]},
  {"ax":660,"ay":0,"bx":660,"by":700,"thickness":12,"openings":[{"kind":"window","offset":110,"width":130},{"kind":"door","offset":470,"width":85}]},
  {"ax":0,"ay":700,"bx":660,"by":700,"thickness":12,"openings":[{"kind":"window","offset":480,"width":150}]},
  {"ax":0,"ay":0,"bx":0,"by":700,"thickness":12,"openings":[{"kind":"window","offset":80,"width":130}]},
  {"ax":330,"ay":0,"bx":330,"by":700,"thickness":10,"openings":[{"kind":"door","offset":250,"width":85},{"kind":"door","offset":440,"width":85}]},
  {"ax":330,"ay":400,"bx":660,"by":400,"thickness":10,"openings":[{"kind":"door","offset":160,"width":80}]},
  {"ax":330,"ay":240,"bx":0,"by":240,"thickness":8,"openings":[]},
  {"ax":330,"ay":565,"bx":660,"by":565,"thickness":8,"openings":[]}
]}`
