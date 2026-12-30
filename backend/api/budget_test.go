package api

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Model a ready replica: production caps each pool at 10 and pings the
// database before serving. Do not measure a machine-sized, uninitialized pool
// in a correctness test for the shared quota. Keep the real two-second timeout.
func readyBudgetPool(t *testing.T, maxConns int32) *pgxpool.Pool {
	t.Helper()
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("requires isolated PostgreSQL")
	}
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		t.Fatal(err)
	}
	cfg.MaxConns = maxConns
	cfg.ConnConfig.ConnectTimeout = 5 * time.Second
	pool, err := pgxpool.NewWithConfig(t.Context(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if err := pool.Ping(t.Context()); err != nil {
		t.Fatal(err)
	}
	return pool
}

// Check the quota primitive with synthetic keys. No credentials or model calls.
func TestBudgetSharedConcurrentRecovery(t *testing.T) {
	ctx := t.Context()
	a, b := readyBudgetPool(t, 10), readyBudgetPool(t, 10)
	left, right := &Server{}, &Server{}
	one, two := uuid.New(), uuid.New()
	defer func() { _, _ = a.Exec(ctx, "DELETE FROM request_window WHERE subject=$1 OR subject=$2", one, two) }()
	var accepted, limited, other atomic.Int32
	var group sync.WaitGroup
	for i := 0; i < 24; i++ {
		group.Add(1)
		go func() {
			defer group.Done()
			pool := []*pgxpool.Pool{a, b}[i%2]
			replica := []*Server{left, right}[i%2]
			wait, err := replica.reserveBudget(ctx, pool, "external", one, 7, time.Minute)
			if err != nil {
				t.Errorf("quota transaction failed (deadline exceeded: %t, error type: %T)", errors.Is(err, context.DeadlineExceeded), err)
				other.Add(1)
			} else if wait > 0 && wait <= 60 {
				limited.Add(1)
			} else if wait == 0 {
				accepted.Add(1)
			} else {
				t.Errorf("invalid retry delay: %d", wait)
				other.Add(1)
			}
		}()
	}
	group.Wait()
	if accepted.Load() != 7 || limited.Load() != 17 || other.Load() != 0 {
		t.Fatalf("accepted=%d limited=%d errors=%d", accepted.Load(), limited.Load(), other.Load())
	}
	for _, db := range []*pgxpool.Pool{a, b} {
		if n := db.Stat().TotalConns(); n > 2 {
			t.Fatalf("one short quota burst occupied %d connections", n)
		}
	}
	if wait, err := left.reserveBudget(ctx, a, "external", two, 7, time.Minute); err != nil || wait != 0 {
		t.Error("different household throttled")
	}
	if wait, err := right.reserveBudget(ctx, b, "other", one, 7, time.Minute); err != nil || wait != 0 {
		t.Error("unrelated service throttled")
	}
	if _, err := a.Exec(ctx, `UPDATE request_window SET renew_at=now()-interval '1 second' WHERE subject=$1`, one); err != nil {
		t.Fatal(err)
	}
	if wait, err := right.reserveBudget(ctx, b, "external", one, 7, time.Minute); err != nil || wait != 0 {
		t.Error("window did not reopen")
	}
}

// Simulate an overloaded database without relying on the host scheduler or
// environment. Under pressure, never bypass a quota or spend an extra slot.
func TestBudgetSharedSaturatedPoolDeniesUntilReady(t *testing.T) {
	pool := readyBudgetPool(t, 4)
	server := &Server{accounts: NewPGAccountsWithPool(pool)}
	server.ConfigureDeployment(DeploymentOptions{Group: "budget-test"})
	subject := uuid.New()
	defer func() { _, _ = pool.Exec(t.Context(), "DELETE FROM request_window WHERE subject=$1", subject) }()
	held := make([]*pgxpool.Conn, 0, 4)
	release := sync.OnceFunc(func() {
		for _, c := range held {
			c.Release()
		}
	})
	defer release()
	for len(held) < cap(held) {
		c, err := pool.Acquire(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		held = append(held, c)
	}
	try := func(ctx context.Context, want int) {
		t.Helper()
		req := httptest.NewRequestWithContext(ctx, http.MethodPost, "/api/butler/parse", nil)
		out := httptest.NewRecorder()
		allowed := server.takeBudget(out, req, "test", subject, 1, time.Minute)
		if allowed != (want == http.StatusOK) || out.Code != want {
			t.Fatalf("allowed=%v code=%d, expected %d", allowed, out.Code, want)
		}
		if want == http.StatusTooManyRequests && out.Header().Get("Retry-After") == "" {
			t.Fatal("throttle response lacks retry delay")
		}
	}
	limited, cancel := context.WithTimeout(t.Context(), 150*time.Millisecond)
	defer cancel()
	try(limited, http.StatusServiceUnavailable)
	release()
	try(t.Context(), http.StatusOK)
	try(t.Context(), http.StatusTooManyRequests)
}

func TestBudgetSharedCancelledQueueDoesNotTakeSlot(t *testing.T) {
	var q requestSlots
	for range 2 {
		release, err := q.acquire(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		defer release()
	}
	ctx, cancel := context.WithTimeout(t.Context(), 40*time.Millisecond)
	defer cancel()
	if _, err := q.acquire(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("saturated queue should honor the caller deadline, got %v", err)
	}
}
