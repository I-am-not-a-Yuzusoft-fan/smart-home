package api_test

import (
	"context"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
)

// Block only the HTTP response, after its transaction has committed. Any new
// database acquisition must belong to the requests that follow.
type heldAgentResponse struct {
	*httptest.ResponseRecorder
	started chan int
	resume  <-chan struct{}
}

func (w heldAgentResponse) WriteHeader(status int) {
	w.started <- status
	<-w.resume
	w.ResponseRecorder.WriteHeader(status)
}

func occupyAgentReads(t *testing.T, a agentClient) func() {
	t.Helper()
	resume := make(chan struct{})
	var group sync.WaitGroup
	release := sync.OnceFunc(func() {
		close(resume)
		group.Wait()
	})
	t.Cleanup(release)
	for _, path := range []string{"/api/agent/tick", "/api/agent"} {
		req := httptest.NewRequest("GET", path, nil)
		a.authorize(req)
		w := heldAgentResponse{httptest.NewRecorder(), make(chan int, 1), resume}
		group.Go(func() { a.srv.ServeHTTP(w, req) })
		select {
		case status := <-w.started:
			if status != 200 {
				t.Fatalf("occupying %s returned %d", path, status)
			}
		case <-time.After(3 * time.Second):
			t.Fatalf("reader did not reach %s", path)
		}
	}
	return release
}

func TestAgentReadQueueTimeoutAndCancellation(t *testing.T) {
	a := agentSetup(t, "latest")
	id := a.lamp(t)
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"inventory":true}`, 200)
	release := occupyAgentReads(t, a)
	before := a.pool.Stat().AcquireCount()
	for i, path := range []string{"/api/agent", "/api/agent/tick", "/api/agent/insights/" + id.String()} {
		ctx, cancel := context.WithTimeout(t.Context(), 40*time.Millisecond)
		if i == 1 {
			cancel()
		}
		result := a.requestContext(ctx, "GET", path, "")
		cancel()
		if result.Code != 503 || result.Header().Get("Retry-After") == "" || result.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("saturated %s returned %d without a safe rejection", path, result.Code)
		}
	}
	if got := a.pool.Stat().AcquireCount() - before; got != 0 {
		t.Errorf("cancelled or expired readers acquired %d connections", got)
	}
	// Cancelling a preview, withdrawing consent and reading the session must
	// not wait for the polling clients.
	a.call(t, "DELETE", "/api/agent/preview", `{"token":"`+uuid.NewString()+`"}`, 200)
	a.call(t, "DELETE", "/api/agent", "", 200)
	a.call(t, "GET", "/api/auth/me", "", 200)
	release()
	a.call(t, "GET", "/api/agent", "", 200)
}

// Observe queue timeout setup without sleeping or adding hooks in production.
type agentQueueContext struct {
	context.Context
	started func()
}

func (q agentQueueContext) Deadline() (time.Time, bool) {
	q.started()
	return q.Context.Deadline()
}

func TestAgentReadQueueRechecksAccess(t *testing.T) {
	admin := agentSetup(t, "latest")
	id := admin.lamp(t)
	member := admin
	member.user = uuid.New()
	member.login(t, "member")
	member.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"inventory":true,"memory":true}`, 200)
	member.call(t, "PUT", "/api/agent/memory/"+id.String(), `{"note":"排队前的私有备注"}`, 200)
	if !strings.Contains(member.call(t, "GET", "/api/agent", "", 200), "排队前的私有备注") {
		t.Fatal("missing initial note")
	}
	release := occupyAgentReads(t, admin)
	started := make(chan struct{})
	ctx := agentQueueContext{t.Context(), sync.OnceFunc(func() { close(started) })}
	result := make(chan *httptest.ResponseRecorder, 1)
	go func() { result <- member.requestContext(ctx, "GET", "/api/agent", "") }()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("request did not reach queue")
	}
	admin.call(t, "PUT", "/api/household/members/"+member.user.String()+"/policy", `{"restricted":true,"grants":[]}`, 200)
	release()
	got := <-result
	if got.Code != 403 || strings.Contains(got.Body.String(), "排队前的私有备注") {
		t.Fatalf("queued reader used stale access, status %d", got.Code)
	}
}
