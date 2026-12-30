package api_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control/controltest"
)

func pageRequest(handler http.Handler, cookie *http.Cookie, page, revision, method, path, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.AddCookie(cookie)
	req.Header.Set("X-Requested-With", "fetch")
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Plan-Page", page)
	if revision != "" {
		req.Header.Set("X-Plan-Revision", revision)
	}
	res := httptest.NewRecorder()
	handler.ServeHTTP(res, req)
	return res
}

func revisionOf(t *testing.T, r *httptest.ResponseRecorder, status int) string {
	t.Helper()
	v := r.Header().Get("X-Plan-Revision")
	if r.Code != status || len(v) < 16 {
		t.Fatalf("expected versioned status %d, got %d and revision=%q", status, r.Code, v)
	}
	return v
}

func layoutReplicas(t *testing.T) (http.Handler, http.Handler, *http.Cookie, *pgxpool.Pool) {
	t.Helper()
	controltest.Scope(t)
	raw := os.Getenv("TEST_DATABASE_URL")
	if strings.HasPrefix(raw, "postgres://") || strings.HasPrefix(raw, "postgresql://") {
		dsn, err := url.Parse(raw)
		if err != nil {
			t.Fatal("could not parse the isolated test DSN")
		}
		q := dsn.Query()
		q.Set("pool_max_conns", "4")
		dsn.RawQuery = q.Encode()
		t.Setenv("TEST_DATABASE_URL", dsn.String())
	} else {
		t.Setenv("TEST_DATABASE_URL", raw+" pool_max_conns=4")
	}
	left, right := newTestServer(t), newTestServer(t)
	return left, right, loginAs(t, left, "zhang"), testPool(t)
}

func TestPlanRevisionSurvivesInstanceSwitchButNotStalePage(t *testing.T) {
	a, b, admin, _ := layoutReplicas(t)
	page := uuid.NewString()
	call := func(h http.Handler, rev, method, path, body string) *httptest.ResponseRecorder {
		return pageRequest(h, admin, page, rev, method, path, body)
	}
	first := revisionOf(t, call(a, "", "GET", "/api/plan", ""), 200)
	post := call(b, first, "POST", "/api/items", `{"typeKey":"sofa","name":"跨实例沙发","x":120,"y":120}`)
	second := revisionOf(t, post, 201)
	if first == second || post.Header().Get("X-Plan-History-Rebased") != "1" {
		t.Fatal("did not rebuild history for the new instance")
	}
	var item itemResponse
	if json.Unmarshal(post.Body.Bytes(), &item) != nil || item.ID == "" {
		t.Fatal("missing item")
	}
	path := "/api/items/" + item.ID
	if res := call(a, first, "GET", "/api/items", ""); res.Code != 409 || strings.Contains(res.Body.String(), item.ID) {
		t.Fatalf("furniture from a different page revision returned: %d", res.Code)
	}
	if res := call(b, second, "GET", "/api/items", ""); res.Code != 200 || !strings.Contains(res.Body.String(), item.ID) {
		t.Fatalf("fresh furniture request rejected: %d", res.Code)
	}
	for _, rev := range []string{first, "not-the-page-revision"} {
		res := call(a, rev, "PATCH", path, `{"x":999}`)
		if res.Code != 409 || res.Header().Get("X-Plan-History") != "stale" || res.Header().Get("X-Plan-Revision") != "" {
			t.Fatalf("stale write not rejected safely, status=%d", res.Code)
		}
	}
	if res := pageRequest(a, admin, uuid.NewString(), second, "PATCH", path, `{"x":999}`); res.Code != 409 {
		t.Fatalf("version reused by another page: %d", res.Code)
	}
	otherLogin := loginAs(t, b, "zhang")
	if res := pageRequest(b, otherLogin, page, second, "PATCH", path, `{"x":999}`); res.Code != 409 {
		t.Fatalf("version reused by another session: %d", res.Code)
	}
	third := revisionOf(t, call(a, second, "PATCH", path, `{"x":250}`), 200)
	if third == second {
		t.Fatal("edit did not advance revision")
	}
	if res := call(b, third, "POST", "/api/plan/history", `{"action":"undo"}`); res.Code != 409 {
		t.Fatalf("another instance undid a write outside its own history: %d", res.Code)
	}
	fourth := revisionOf(t, call(a, third, "POST", "/api/plan/history", `{"action":"undo"}`), 204)
	if fourth == second || fourth == third {
		t.Fatal("undo revived an old page version")
	}
	if res := call(b, second, "PATCH", path, `{"x":999}`); res.Code != 409 {
		t.Fatalf("old version accepted after undo: %d", res.Code)
	}
	if res := call(b, fourth, "PATCH", path, `{"x":300}`); res.Code != 200 {
		t.Fatalf("a fresh version should recover across instances: %d", res.Code)
	}
}

func TestConcurrentPlanRevisionOnlyOneWriteCommits(t *testing.T) {
	a, b, admin, pool := layoutReplicas(t)
	pageA, pageB := uuid.NewString(), uuid.NewString()
	first := revisionOf(t, pageRequest(a, admin, pageA, "", "GET", "/api/plan", ""), 200)
	second := revisionOf(t, pageRequest(b, admin, pageB, "", "GET", "/api/plan", ""), 200)
	if first == second {
		t.Fatal("page-specific revisions must differ")
	}
	// Ensure both preflight reads observe a valid version before allowing
	// either transaction to claim it. No timing assumption about HTTP latency.
	lock, err := pool.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Rollback(t.Context())
	if _, err = lock.Exec(t.Context(), "SELECT layout_revision FROM plan_meta FOR UPDATE"); err != nil {
		t.Fatal(err)
	}
	start := make(chan struct{})
	done := make(chan int, 2)
	var wg sync.WaitGroup
	for i, handler := range []http.Handler{a, b} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			content := fmt.Sprintf(`[{"typeKey":"sofa","name":"批次%d-甲","x":120,"y":120},{"typeKey":"sofa","name":"批次%d-乙","x":200,"y":120}]`, i, i)
			body, _ := json.Marshal(map[string]string{"format": "json", "mode": "overwrite", "content": content})
			done <- pageRequest(handler, admin, []string{pageA, pageB}[i], []string{first, second}[i], "POST", "/api/items/import", string(body)).Code
		}()
	}
	close(start)
	for deadline := time.Now().Add(6 * time.Second); ; {
		var writers int
		if err := pool.QueryRow(t.Context(), `SELECT count(*) FROM pg_locks WHERE relation='plan_meta'::regclass
			AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
			AND locktype='relation' AND mode='RowExclusiveLock' AND granted`).Scan(&writers); err != nil {
			t.Fatal(err)
		}
		if writers >= 2 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("both writers must reach the same household's revision lock")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err := lock.Commit(t.Context()); err != nil {
		t.Fatal(err)
	}
	success := 0
	for range 2 {
		select {
		case code := <-done:
			if code == 200 {
				success++
			}
			if code != 200 && code != 409 {
				t.Fatalf("unexpected import response: %d", code)
			}
		case <-time.After(10 * time.Second):
			t.Fatal("two editors exhausted the database pool")
		}
	}
	wg.Wait()
	if success != 1 {
		t.Fatalf("expected one 200 and one 409, got %d successes", success)
	}
	var names []string
	if err := pool.QueryRow(t.Context(), "SELECT coalesce(array_agg(name ORDER BY name),'{}') FROM item WHERE name LIKE '批次%'").Scan(&names); err != nil {
		t.Fatal(err)
	}
	if len(names) != 2 || !strings.HasPrefix(names[0], strings.Split(names[1], "-")[0]+"-") {
		t.Fatalf("expected a single complete winning import, got %v", names)
	}
}
