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
			return `{"tool":"layout","room":` + testRoom + `,"text":"已经核对缩略图"}`
		case strings.Contains(input, "帮我配置一套5回家流程") || strings.Contains(input, "修改定时流程"):
			repeat, minute := "daily", 1020
			if strings.Contains(input, "改成工作日六点") {
				repeat, minute = "weekdays", 1080
			}
			return fmt.Sprintf(`{"tool":"routine","routine":{"title":"回家流程","repeat":"%s","actions":[{"index":1,"on":true,"minute":%d}]},"text":"使用现有灯具，时间按下午估算。" }`, repeat, minute)
		case strings.Contains(input, "出门"):
			return `{"tool":"remind","text":"带上钥匙","minute":510}`
		default:
			return `{"tool":"reply","text":"已收到问题"}`
		}
	})
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"inventory":true,"memory":true,"reminders":true,"dot":true,"trace":true,"import":true}`, 200)
	server := httptest.NewServer(a.srv)
	defer server.Close()
	data, err := json.Marshal(map[string]string{"url": server.URL, "name": a.cookie.Name, "value": a.cookie.Value})
	if err != nil {
		t.Fatal(err)
	}
	runAgentScript(t, data, "scripts/check_inference.py")
}
