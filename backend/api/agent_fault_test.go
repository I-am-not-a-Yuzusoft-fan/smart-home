package api_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
)

type heldAgentCommand struct {
	api.CommandHandler
	revoke func()
}

func (h heldAgentCommand) Handle(ctx context.Context, c control.Command) (control.CommandResult, error) {
	h.revoke()
	if c.BeforeDispatch != nil && c.BeforeDispatch(ctx) != nil {
		return control.CommandResult{}, &control.CommandError{Code: "CONFLICT", Message: "已撤权"}
	}
	return h.CommandHandler.Handle(ctx, c)
}

func TestAgentRevokedWhileWaitingForDevice(t *testing.T) {
	a := agentSetup(t, "latest")
	id := a.lamp(t)
	meta := a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"inventory":true,"memory":true,"reminders":true,"lights":true}`, 200)
	var profile struct{ Now time.Time }
	if err := json.Unmarshal([]byte(meta), &profile); err != nil {
		t.Fatal(err)
	}
	a.call(t, "PUT", "/api/agent/memory/"+id.String(), fmt.Sprintf(`{"minute":%d,"target":true}`, profile.Now.Hour()*60+profile.Now.Minute()), 200)
	preview := a.call(t, "POST", "/api/agent/preview", `{"itemId":"`+id.String()+`"}`, 200)
	var ticket struct{ Token string }
	if err := json.Unmarshal([]byte(preview), &ticket); err != nil {
		t.Fatal(err)
	}
	revoked := false
	a.wrapCommands = func(h api.CommandHandler) api.CommandHandler {
		return heldAgentCommand{h, func() { a.call(t, "DELETE", "/api/agent", "", 200); revoked = true }}
	}
	a.serve(t, "latest")
	a.call(t, "POST", "/api/agent/confirm", `{"itemId":"`+id.String()+`","token":"`+ticket.Token+`"}`, 409)
	var count int
	if err := a.pool.QueryRow(context.Background(), "SELECT count(*) FROM command_log WHERE household_id=$1", a.home).Scan(&count); err != nil || count != 0 || !revoked {
		t.Fatal("等待设备时撤回授权，不得下发", err)
	}
}

// Force a connection loss after the simulator commit but before any response
// bytes reach the browser. A new HTTP process object has no in-memory tickets.
func TestAgentLostResponseAndRestart(t *testing.T) {
	a := agentSetup(t, "latest")
	id := a.lamp(t)
	meta := a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"inventory":true,"memory":true,"reminders":true,"lights":true}`, 200)
	var profile struct{ Now time.Time }
	if err := json.Unmarshal([]byte(meta), &profile); err != nil {
		t.Fatal(err)
	}
	a.call(t, "PUT", "/api/agent/memory/"+id.String(), fmt.Sprintf(`{"minute":%d,"target":true}`, profile.Now.Hour()*60+profile.Now.Minute()), 200)
	preview := a.call(t, "POST", "/api/agent/preview", `{"itemId":"`+id.String()+`"}`, 200)
	var ticket struct{ Token string }
	if err := json.Unmarshal([]byte(preview), &ticket); err != nil {
		t.Fatal(err)
	}
	body := `{"itemId":"` + id.String() + `","token":"` + ticket.Token + `"}`
	const path = "/api/agent/confirm"
	committed := make(chan int, 1)
	server := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		result := httptest.NewRecorder()
		a.srv.ServeHTTP(result, r)
		committed <- result.Code
		panic(http.ErrAbortHandler)
	}))
	defer server.Close()
	req, err := http.NewRequest(http.MethodPost, server.URL+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	a.authorize(req)
	client := server.Client()
	client.Timeout = 5 * time.Second
	if res, err := client.Do(req); err == nil {
		res.Body.Close()
		t.Fatal("未能注入响应中断")
	}
	select {
	case code := <-committed:
		if code != 200 {
			t.Fatalf("中断前必须成功提交，实际 %d", code)
		}
	case <-time.After(time.Second):
		t.Fatal("指令未到达模拟器")
	}
	server.Close()
	a.serve(t, "latest")
	a.call(t, "POST", path, body, 409)
	if s := a.call(t, "GET", "/api/agent", "", 200); !strings.Contains(s, `"on":true`) {
		t.Fatal("重启后应读到最新状态")
	}
	var logged int
	if err := a.pool.QueryRow(context.Background(), "SELECT count(*) FROM command_log WHERE household_id=$1 AND status='ok'", a.home).Scan(&logged); err != nil || logged != 1 {
		t.Fatalf("只允许一次成功指令，实际 %d %v", logged, err)
	}
}
