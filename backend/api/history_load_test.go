package api_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// All three accounts use a single replica, two upstream calls and one real
// PG pool. The fake upstream is deliberately slower than the old 1s queue.
// A cancelled waiter has no right to send its history later.
func TestThreeHouseholdsWithSlowHistory(t *testing.T) {
	var clients []agentClient
	var wg sync.WaitGroup
	var requests, active, peak atomic.Int32
	start := make(chan struct{})
	occupied := make(chan struct{}, 2)
	unblock := make(chan struct{})
	var once sync.Once
	release := func() { once.Do(func() { close(unblock) }) }
	defer release()
	const rounds = 192
	for h := 0; h < 3; h++ {
		c := agentSetup(t, "latest")
		if h == 0 {
			c.withModel(t, func(raw string) string {
				n := active.Add(1)
				defer active.Add(-1)
				for x := peak.Load(); n > x; x = peak.Load() {
					if peak.CompareAndSwap(x, n) {
						break
					}
				}
				seq := requests.Add(1)
				if seq <= 2 {
					occupied <- struct{}{}
					select {
					case <-unblock:
					case <-time.After(6 * time.Second):
						t.Error("model gate stuck")
					}
				}
				if strings.Contains(raw, "WITHDRAWN") {
					t.Error("queued cancellation was transmitted")
				}
				for id := range 3 {
					marker := fmt.Sprintf("origin-%d-", id)
					if !strings.Contains(raw, marker) {
						continue
					}
					if strings.Count(raw, "origin-") != rounds || strings.Count(raw, marker) != rounds || !strings.Contains(raw, marker+"000") || !strings.Contains(raw, marker+"191") {
						t.Error("lost or mixed conversations")
					}
					if strings.Contains(raw, "家庭管家 Dot") {
						return fmt.Sprintf(`{"tool":"reply","text":"answer-%d"}`, id)
					}
					return fmt.Sprintf(`{"reply":"answer-%d"}`, id)
				}
				t.Error("no history")
				return "{}"
			})
		} else {
			c.srv = clients[0].srv
		}
		c.call(t, "PUT", "/api/agent/tools", dotRoutineGrant, 200)
		clients = append(clients, c)
	}
	type result struct {
		home, code int
		duration   time.Duration
		valid      bool
	}
	results := make(chan result, 4)
	send := func(ctx context.Context, id int, query string) {
		t.Helper()
		path := "/api/butler/parse"
		history := make([]any, rounds)
		for n := range history {
			text := fmt.Sprintf("origin-%d-%03d", id, n) + strings.Repeat("长对话", 45)
			if id == 1 {
				history[n] = "用户 " + text + "\n助手 收到"
			} else {
				history[n] = map[string]string{"user": text, "assistant": "收到"}
			}
		}
		req := map[string]any{"direct": true, "allowExternalLLM": true, "expectedModel": "gpt-4.1-mini", "expectedProvider": "openai", "expectedPersonal": false, "utterance": query, "history": history}
		if id == 1 {
			path = infer
			req = map[string]any{"mode": "dot", "prompt": query, "consent": true, "history": history, "provider": "openai", "model": "gpt-4.1-mini", "dialogue": true, "inventory": true}
		}
		body, _ := json.Marshal(req)
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			t0 := time.Now()
			r := clients[id].requestContext(ctx, "POST", path, string(body))
			results <- result{id, r.Code, time.Since(t0), strings.Contains(r.Body.String(), fmt.Sprintf("answer-%d", id))}
		}()
	}
	send(t.Context(), 0, "继续聊")
	send(t.Context(), 1, "接着说")
	close(start)
	for range 2 {
		select {
		case <-occupied:
		case <-time.After(6 * time.Second):
			t.Fatal("no upstream request")
		}
	}
	send(t.Context(), 2, "最早提过什么")
	ctx, cancel := context.WithTimeout(t.Context(), 140*time.Millisecond)
	defer cancel()
	send(ctx, 1, "WITHDRAWN")
	time.Sleep(1300 * time.Millisecond)
	release()
	wg.Wait()
	close(results)
	successful := 0
	for r := range results {
		if r.code == http.StatusOK && r.valid {
			successful++
			t.Logf("home=%d turns=%d time=%s", r.home, rounds, r.duration.Round(time.Millisecond))
		}
	}
	if peak.Load() != 2 || requests.Load() != 3 || successful != 3 {
		t.Fatalf("peak=%d sent=%d replied=%d", peak.Load(), requests.Load(), successful)
	}
}
