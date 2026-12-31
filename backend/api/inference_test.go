package api_test

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/policy"
)

type fakeModel func(*http.Request) (*http.Response, error)

func (fn fakeModel) RoundTrip(r *http.Request) (*http.Response, error) { return fn(r) }
func (a *agentClient) withModel(t *testing.T, reply func(string) string) {
	t.Helper()
	a.planner = policy.NewLLMClientWithHTTPClient(policy.OfficialModel("gpt-4.1-mini", "fixture"), &http.Client{Transport: fakeModel(func(r *http.Request) (*http.Response, error) {
		raw, _ := io.ReadAll(r.Body)
		data, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{"message": map[string]any{"content": reply(string(raw))}}}})
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(string(data)))}, nil
	})})
	a.serve(t, "latest")
}

const infer = "/api/agent/infer"
const dotTask = `{"provider":"openai","model":"gpt-4.1-mini","mode":"dot","prompt":"明晚提醒我去上课","consent":true}`

func TestInferenceBoundaries(t *testing.T) {
	a := agentSetup(t, "latest")
	calls := 0
	a.withModel(t, func(payload string) string {
		calls++
		if strings.Contains(payload, a.user.String()) || strings.Contains(payload, a.home.String()) || strings.Contains(payload, "PRIVATE") {
			t.Error("private context leaked")
		}
		return `{"tool":"remind","text":"上课","minute":1200}`
	})
	a.call(t, "POST", infer, dotTask, 403)
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"dot":true,"inventory":true,"memory":true,"reminders":true}`, 200)
	a.call(t, "POST", "/api/agent/dot", `{"op":"add","text":"PRIVATE"}`, 200)
	a.call(t, "POST", infer, strings.Replace(dotTask, "true", "false", 1), 403)
	a.call(t, "POST", infer, strings.Replace(dotTask, "openai", "gemini", 1), 409)
	if calls != 0 {
		t.Fatal("unexpected model call")
	}
	got := a.call(t, "POST", infer, dotTask, 200)
	if calls != 1 || !strings.Contains(got, `"tool":"remind"`) || strings.Contains(a.call(t, "GET", "/api/agent", "", 200), "上课") {
		t.Fatal("expected an inert draft only")
	}
}

func TestInferenceReadThenPropose(t *testing.T) {
	a := agentSetup(t, "latest")
	id := a.lamp(t)
	calls := 0
	a.withModel(t, func(payload string) string {
		calls++
		if strings.Contains(payload, id.String()) {
			t.Error("permanent ID sent")
		}
		if calls == 1 {
			return `{"tool":"read","index":1}`
		}
		var request struct{ Messages []struct{ Content string } }
		if err := json.Unmarshal([]byte(payload), &request); err != nil || len(request.Messages) < 2 {
			t.Fatal("bad provider envelope")
		}
		content := request.Messages[1].Content
		if calls == 2 {
			if !strings.Contains(content, `"observation"`) || !strings.Contains(content, `"on":false`) {
				t.Error("no tool result in observation")
			}
		} else if strings.Contains(content, `"observation"`) || strings.Contains(content, `"inventory"`) || strings.Contains(request.Messages[0].Content, `"tool":"switch"`) {
			t.Error("request without inventory still exposed observations or switch protocol")
		}
		return `{"tool":"switch","index":1,"on":true}`
	})
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"dot":true,"inventory":true,"control":true}`, 200)
	input := strings.Replace(dotTask, `"consent"`, `"inventory":true,"consent"`, 1)
	input = strings.Replace(input, "明晚提醒我去上课", "请打开阅读灯", 1)
	got := a.call(t, "POST", infer, input, 200)
	if calls != 2 || !strings.Contains(got, id.String()) || strings.Contains(got, "token") {
		t.Fatal("wrong tool proposal")
	}
	a.call(t, "POST", infer, dotTask, 403)
	if calls != 3 {
		t.Fatal("unexpected retry or missing restricted proposal")
	}
}
func TestInferenceRevocationDuringSlowCall(t *testing.T) {
	a := agentSetup(t, "latest")
	started, release := make(chan struct{}), make(chan struct{})
	a.withModel(t, func(string) string {
		close(started)
		select {
		case <-release:
		case <-time.After(5 * time.Second):
		}
		return `{"tool":"reply","text":"stale"}`
	})
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"dot":true}`, 200)
	copy := a
	result := make(chan int, 1)
	go func() { result <- copy.request("POST", infer, dotTask).Code }()
	select {
	case <-started:
	case <-time.After(4 * time.Second):
		t.Fatal("model did not start")
	}
	before := time.Now()
	a.call(t, "PUT", "/api/agent/tools", `{}`, 200)
	close(release)
	if time.Since(before) > 2*time.Second || <-result != 409 {
		t.Fatal("model blocked revocation or returned stale data")
	}
}
func TestInferenceInvalidGeometryRepairedOnce(t *testing.T) {
	a := agentSetup(t, "latest")
	calls := 0
	a.withModel(t, func(payload string) string {
		calls++
		if calls == 1 {
			return `{"tool":"layout","walls":[]}`
		}
		if !strings.Contains(payload, "layoutError") {
			t.Error("missing correction feedback")
		}
		return `{"tool":"layout","walls":[{"ax":0,"ay":0,"bx":500,"by":0,"thickness":12},{"ax":0,"ay":0,"bx":0,"by":350,"thickness":12},{"ax":0,"ay":350,"bx":500,"by":350,"thickness":12},{"ax":500,"ay":0,"bx":500,"by":350,"thickness":12}]}`
	})
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"trace":true}`, 200)
	input := strings.Replace(dotTask, `"mode":"dot"`, `"mode":"agent","draft":{"automatic":true,"version":1,"walls":[]}`, 1)
	got := a.call(t, "POST", infer, input, 200)
	if calls != 2 || !strings.Contains(got, `"walls"`) || strings.Contains(got, "token") {
		t.Fatal("invalid plan proposal")
	}
	if strings.Contains(a.call(t, "GET", "/api/plan", "", 200), `"thickness":12`) {
		t.Fatal("changed real walls")
	}
}

func TestInferenceRefusesUnsupportedActionsAndMalformedOutput(t *testing.T) {
	a := agentSetup(t, "latest")
	answer := ""
	calls := 0
	a.withModel(t, func(string) string { calls++; return answer })
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"dot":true,"inventory":true}`, 200)
	for _, tc := range []struct {
		out    string
		status int
	}{
		{`{"tool":"switch","index":1,"on":true}`, 403},
		{`{"tool":"remember","text":"test"}`, 403},
		{`{"tool":"clear"}`, 403},
		{`{"tool":"layout","walls":[]}`, 403},
		{`{"tool":"reply","text":"ok","token":"unsolicited"}`, 400},
		{`not-json`, 502},
		{strings.Repeat("x", 130<<10), 502},
	} {
		answer = tc.out
		a.call(t, "POST", infer, dotTask, tc.status)
	}
	before := calls
	a.call(t, "POST", infer, strings.Replace(dotTask, `"consent"`, `"memory":true,"consent"`, 1), 403)
	a.call(t, "POST", infer, strings.Replace(dotTask, `"consent"`, `"image":"data","consent"`, 1), 403)
	a.call(t, "POST", infer, strings.Replace(dotTask, `"prompt"`, `"unknown":true,"prompt"`, 1), 400)
	if calls != before {
		t.Fatal("leaked request before consent")
	}
}

func TestInferenceMicroIsolation(t *testing.T) {
	// This optional phase exercises the same 12 account boundaries near
	// the provider budget. Keep fixtures out of ordinary small test runs.
	const rounds = 180
	long := os.Getenv("RUN_AGENT_LONG_HISTORY") == "1"
	var inflight, peak, calls atomic.Int32
	var clients []agentClient
	for i := 0; i < 3; i++ {
		a := agentSetup(t, "latest")
		if i == 0 {
			a.withModel(t, func(payload string) string {
				current := inflight.Add(1)
				defer inflight.Add(-1)
				calls.Add(1)
				for old := peak.Load(); old < current; old = peak.Load() {
					if peak.CompareAndSwap(old, current) {
						break
					}
				}
				time.Sleep(20 * time.Millisecond)
				// Match only the caller's private journal. The model never gets account IDs.
				for n := 0; n < 12; n++ {
					if strings.Contains(payload, fmt.Sprintf("user-%02d", n)) {
						if long && (strings.Count(payload, "account-history-") != rounds || strings.Count(payload, fmt.Sprintf("account-history-%02d/", n)) != rounds || !strings.Contains(payload, "/000/") || !strings.Contains(payload, "/179/")) {
							t.Error("history was lost or crossed accounts")
						}
						if strings.Count(payload, "secret-") != 1 || !strings.Contains(payload, fmt.Sprintf("secret-%02d", n)) {
							t.Error("mixed account memory")
						}
						return fmt.Sprintf(`{"tool":"reply","text":"ok-%02d"}`, n)
					}
				}
				t.Error("unknown scope")
				return "{}"
			})
		} else {
			a.srv = clients[0].srv
		}
		for m := 0; m < 4; m++ {
			c := a
			if m > 0 {
				c.user = uuid.New()
				c.login(t, "member")
			}
			c.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"dot":true,"inventory":true,"memory":true}`, 200)
			c.call(t, "POST", "/api/agent/dot", fmt.Sprintf(`{"op":"add","text":"secret-%02d"}`, len(clients)), 200)
			clients = append(clients, c)
		}
	}
	bodies := make([]string, len(clients))
	for n := range clients {
		task := strings.Replace(dotTask, `"prompt":"明晚提醒我去上课"`, fmt.Sprintf(`"memory":true,"prompt":"user-%02d"`, n), 1)
		if long {
			var history []string
			for row := range rounds {
				history = append(history, fmt.Sprintf("用户 account-history-%02d/%03d/%s\n助手 %s", n, row, strings.Repeat("灯", 480), strings.Repeat("好", 970)))
			}
			raw, err := json.Marshal(history)
			if err != nil {
				t.Fatal(err)
			}
			task = strings.TrimSuffix(task, "}") + `,"history":` + string(raw) + "}"
		}
		bodies[n] = task
	}
	var wg sync.WaitGroup
	elapsed := make([]time.Duration, 2*len(clients))
	startAll := make(chan struct{})
	for n, client := range clients {
		for tab := range 2 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-startAll
				begin := time.Now()
				reply := client.request("POST", infer, bodies[n])
				elapsed[n*2+tab] = time.Since(begin)
				if reply.Code != 200 || !strings.Contains(reply.Body.String(), fmt.Sprintf("ok-%02d", n)) {
					t.Errorf("unexpected result for %d, status %d", n, reply.Code)
				}
			}()
		}
	}
	start := time.Now()
	close(startAll)
	wg.Wait()
	if calls.Load() != 24 || peak.Load() > 2 {
		t.Fatalf("unexpected calls/peak: %d/%d", calls.Load(), peak.Load())
	}
	slices.Sort(elapsed)
	t.Logf("3 households, 12 accounts, 24 tasks with 20 ms fixture: peak %d, elapsed %v; body=%d, p50=%s, p95=%s, max=%s", peak.Load(), time.Since(start), len(bodies[0]), elapsed[11], elapsed[22], elapsed[23])
}
func TestDotReadSharesOnlyRequestedScalarState(t *testing.T) {
	a := agentSetup(t, "latest")
	id := a.lamp(t)
	a.fixture(t, `INSERT INTO capability_state(item_id,capability_key,value,source,updated_at)
 VALUES($1,'brightness','63','manual',now()),($1,'color_temp','4101','timeout',now()),($1,'private','"private-reading"','manual',now())`, id)
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"dot":true,"inventory":true}`, 200)
	calls := 0
	a.withModel(t, func(body string) string {
		calls++
		var request struct{ Messages []struct{ Content string } }
		if err := json.Unmarshal([]byte(body), &request); err != nil || len(request.Messages) < 2 {
			t.Fatal("invalid payload")
		}
		data := request.Messages[1].Content
		if strings.Contains(data, "private-reading") || strings.Contains(data, "4101") || strings.Contains(data, id.String()) {
			t.Error("private, expired or identifying state disclosed")
		}
		if calls == 1 {
			if strings.Contains(data, `"brightness":63`) {
				t.Error("broadcast before tool read")
			}
			return `{"tool":"read","index":1}`
		}
		if !strings.Contains(data, `"brightness":63`) || !strings.Contains(data, `"on":false`) {
			t.Error("missing brightness or switch")
		}
		return `{"tool":"reply","text":"阅读灯当前关闭，亮度 63%。"}`
	})
	in := strings.Replace(dotTask, `"consent"`, `"inventory":true,"consent"`, 1)
	in = strings.Replace(in, "明晚提醒我去上课", "阅读灯现在是什么状态，亮度多少？", 1)
	if got := a.call(t, "POST", infer, in, 200); calls != 2 || !strings.Contains(got, "63%") {
		t.Fatal("missing observed reply")
	}
}
func TestDotRefusesInstantSwitchForDeferredRequest(t *testing.T) {
	a := agentSetup(t, "latest")
	a.lamp(t)
	a.withModel(t, func(string) string { return `{"tool":"switch","index":1,"on":true}` })
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"dot":true,"inventory":true,"control":true}`, 200)
	input := strings.Replace(dotTask, `"consent"`, `"inventory":true,"consent"`, 1)
	for _, prompt := range []string{"17:00打开阅读灯", "五分钟后开灯", "帮我每天9:00关灯", "明晚提醒我去关灯", "不要开阅读灯", "晚上八点打开灯", "如果回家时开灯会亮吗？"} {
		got := a.call(t, "POST", infer, strings.Replace(input, "明晚提醒我去上课", prompt, 1), 200)
		if !strings.Contains(got, `"tool":"reply"`) || strings.Contains(got, "itemId") {
			t.Errorf("%s 被替换为即时设备控制", prompt)
		}
	}
}

func TestInferenceNormalizesPlainReversedWallsWithoutSecondCall(t *testing.T) {
	a := agentSetup(t, "latest")
	calls := 0
	a.withModel(t, func(string) string { calls++; return misalignedVisionPlan })
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"trace":true}`, 200)
	input := strings.Replace(dotTask, `"mode":"dot"`, `"mode":"agent","draft":{"automatic":true,"version":1,"walls":[]}`, 1)
	got := a.call(t, "POST", infer, input, 200)
	if calls != 1 || !strings.Contains(got, `"ax":0,"ay":240,"bx":330,"by":240`) {
		t.Fatal("reverse endpoints cost an extra model call or were lost")
	}
}
