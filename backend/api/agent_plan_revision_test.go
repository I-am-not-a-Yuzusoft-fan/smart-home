package api_test

import (
	"encoding/json"
	"io"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/google/uuid"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

// Keep the plan version and page revision separate. Furniture and underlay
// changes can advance the page revision without changing the wall version.
func newAgentPlanPreview(t *testing.T) (agentClient, string, string) {
	t.Helper()
	a := agentSetup(t, "latest")
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"trace":true}`, 200)
	before := revisionOf(t, a.request("GET", "/api/plan", ""), 200)
	body := `{"version":1,"walls":[
		{"ax":10,"ay":10,"bx":610,"by":10,"thickness":20},
		{"ax":10,"ay":10,"bx":10,"by":610,"thickness":20},
		{"ax":10,"ay":610,"bx":610,"by":610,"thickness":20},
		{"ax":610,"ay":10,"bx":610,"by":610,"thickness":20}
	]}`
	var ticket struct{ Token string }
	res := a.call(t, "POST", "/api/agent/plan/preview", body, 200)
	if err := json.Unmarshal([]byte(res), &ticket); err != nil || ticket.Token == "" {
		t.Fatal("missing plan preview token")
	}
	if after := revisionOf(t, a.request("GET", "/api/plan", ""), 200); before != after {
		t.Fatal("preview changed the layout revision")
	}
	return a, before, `{"token":"` + ticket.Token + `",` + body[1:]
}

func versionedAgentPlan(a agentClient, revision string, body io.Reader) *httptest.ResponseRecorder {
	req := httptest.NewRequest("POST", "/api/agent/plan", body)
	a.authorize(req)
	req.Header.Set("X-Plan-Revision", revision)
	w := httptest.NewRecorder()
	a.srv.ServeHTTP(w, req)
	return w
}

func TestAgentPlanAdvancesLayoutRevisionAcrossReplicas(t *testing.T) {
	a, before, apply := newAgentPlanPreview(t)
	b := a
	b.page = uuid.New()
	b.serve(t, "latest")
	peerBefore := revisionOf(t, b.request("GET", "/api/plan", ""), 200)
	changed := strings.Replace(apply, `"thickness":20`, `"thickness":25`, 1)
	if got := versionedAgentPlan(a, before, strings.NewReader(changed)); got.Code != 409 {
		t.Fatalf("tampered draft should roll back: %d", got.Code)
	}
	after := revisionOf(t, versionedAgentPlan(a, before, strings.NewReader(apply)), 200)
	if after == before {
		t.Error("Agent import did not advance the editor revision")
	}
	stale := pageRequest(b.srv, b.cookie, b.page.String(), peerBefore, "POST", "/api/items",
		`{"typeKey":"sofa","name":"另一页沙发","x":200,"y":220}`)
	if stale.Code != 409 || stale.Header().Get("X-Plan-History") != "stale" {
		t.Fatalf("another replica accepted a stale furniture write after Agent import: %d", stale.Code)
	}
	peerAfter := revisionOf(t, b.request("GET", "/api/plan", ""), 200)
	undo := pageRequest(a.srv, a.cookie, a.page.String(), after, "POST", "/api/plan/history", `{"action":"undo"}`)
	restored := revisionOf(t, undo, 204)
	if restored == before || restored == after {
		t.Fatal("undo restored an old page revision")
	}
	if got := pageRequest(b.srv, b.cookie, b.page.String(), peerAfter, "GET", "/api/items", ""); got.Code != 409 {
		t.Fatalf("other replica did not detect the undo: %d", got.Code)
	}
	if got := a.call(t, "GET", "/api/plan", "", 200); !strings.Contains(got, `"walls":[]`) {
		t.Fatal("undo did not remove the imported plan")
	}
}

type agentBodyGate struct {
	io.Reader
	firstRead func()
}

func (b agentBodyGate) Read(p []byte) (int, error) {
	b.firstRead()
	return b.Reader.Read(p)
}

func advanceAgentLayoutOnly(t *testing.T, a agentClient) {
	t.Helper()
	ctx := store.WithHousehold(t.Context(), a.home)
	tx, err := store.BeginLayout(ctx, a.pool)
	if err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
}

func TestAgentPlanPreviewExpiresOnLayoutRevisionChange(t *testing.T) {
	a, before, apply := newAgentPlanPreview(t)
	advanceAgentLayoutOnly(t, a)
	current := revisionOf(t, a.request("GET", "/api/plan", ""), 200)
	if current == before {
		t.Fatal("expected a new layout revision")
	}
	if got := versionedAgentPlan(a, current, strings.NewReader(apply)); got.Code != 409 {
		t.Fatalf("a fresh page revision revived an old Agent preview: %d", got.Code)
	}
	if after := revisionOf(t, a.request("GET", "/api/plan", ""), 200); current != after {
		t.Fatal("rejected preview advanced the layout revision")
	}
}

func TestAgentPlanRejectsConcurrentLayoutClaim(t *testing.T) {
	a, before, apply := newAgentPlanPreview(t)
	// The middleware has already validated the opaque page revision when the
	// handler decodes its payload. Commit another edit precisely in this gap,
	// leaving the plan empty and its wall version unchanged.
	body := agentBodyGate{strings.NewReader(apply), sync.OnceFunc(func() {
		advanceAgentLayoutOnly(t, a)
	})}
	res := versionedAgentPlan(a, before, body)
	if res.Code != 409 || res.Header().Get("X-Plan-History") != "stale" || res.Header().Get("X-Plan-Revision") != "" {
		t.Fatalf("a newer transaction won after preflight, got %d instead of stale revision", res.Code)
	}
	var version, revision, walls int
	if err := a.pool.QueryRow(t.Context(), `SELECT version,layout_revision,(SELECT count(*) FROM wall WHERE household_id=$1)
		FROM plan_meta WHERE household_id=$1`, a.home).Scan(&version, &revision, &walls); err != nil {
		t.Fatal(err)
	}
	if version != 1 || revision != 1 || walls != 0 {
		t.Fatalf("rejected import had side effects: version=%d revision=%d walls=%d", version, revision, walls)
	}
}
