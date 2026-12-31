package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http/httptest"
	"os"
	"os/exec"
	"testing"
	"time"
)

func agentTestBuild() string {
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
	ctx, cancel := context.WithTimeout(context.Background(), 160*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "python", "scripts/check_agent.py")
	cmd.Dir = "../.."
	cmd.Stdin = bytes.NewReader(in)
	cmd.Env = append(os.Environ(), "PYTHONUTF8=1", "PGPASSWORD=", "TEST_DATABASE_URL=")
	out, err := cmd.CombinedOutput()
	t.Log(string(out))
	if err != nil {
		t.Fatal(err)
	}
}
