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
			if strings.Contains(input, "模拟不可用") {
				return ""
			}
			if strings.Contains(input, "上一条") && strings.Contains(input, "读书时听轻音乐") {
				return "读书时可以搭配雨声。"
			}
			return "读书时听轻音乐。"
		case strings.Contains(input, "已有茶几向右挪20厘米"):
			idx := 2
			if strings.Contains(input, `index\":1,\"name\":\"茶几`) {
				idx = 1
			}
			return fmt.Sprintf(`{"tool":"move","index":%d,"dx":20,"dy":0}`, idx)
		case strings.Contains(input, "茶几右移30厘米"):
			return `{"tool":"layout","moves":[{"index":2,"x":240,"y":180}],"text":"茶几位置已调整"}`
		case strings.Contains(input, "画个有茶几的客厅"):
			return `{"tool":"layout","room":` + testRoom + `,"text":"已生成客厅草稿"}`
		case strings.Contains(input, "data:image/jpeg;base64,"):
			return `{"tool":"layout","text":"已经核对缩略图"}`
		case strings.Contains(input, "出门"):
			return `{"tool":"remind","text":"带上钥匙","minute":510}`
		case strings.Contains(input, "调整桌子"):
			return `{"tool":"layout","moves":[{"index":1,"x":150,"y":130}],"text":"桌子调整完毕"}`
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
