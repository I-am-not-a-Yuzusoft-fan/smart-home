package api

import (
	"context"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Check the quota primitive with synthetic keys. No credentials or model calls.
func TestBudgetSharedConcurrentRecovery(t *testing.T) {
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("requires isolated PostgreSQL")
	}
	ctx := context.Background()
	a, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	b, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	one, two := uuid.New(), uuid.New()
	defer func() { _, _ = a.Exec(ctx, "DELETE FROM request_window WHERE subject=$1 OR subject=$2", one, two) }()
	var accepted, limited, other atomic.Int32
	var group sync.WaitGroup
	for i := 0; i < 24; i++ {
		group.Add(1)
		go func() {
			defer group.Done()
			pool := []*pgxpool.Pool{a, b}[i%2]
			wait, err := reserveBudget(ctx, pool, "external", one, 7, time.Minute)
			if err != nil {
				other.Add(1)
			} else if wait > 0 && wait <= 60 {
				limited.Add(1)
			} else if wait == 0 {
				accepted.Add(1)
			} else {
				other.Add(1)
			}
		}()
	}
	group.Wait()
	if accepted.Load() != 7 || limited.Load() != 17 || other.Load() != 0 {
		t.Fatalf("accepted=%d limited=%d errors=%d", accepted.Load(), limited.Load(), other.Load())
	}
	if wait, err := reserveBudget(ctx, a, "external", two, 7, time.Minute); err != nil || wait != 0 {
		t.Error("different household throttled")
	}
	if wait, err := reserveBudget(ctx, b, "other", one, 7, time.Minute); err != nil || wait != 0 {
		t.Error("unrelated service throttled")
	}
	if _, err := a.Exec(ctx, `UPDATE request_window SET renew_at=now()-interval '1 second' WHERE subject=$1`, one); err != nil {
		t.Fatal(err)
	}
	if wait, err := reserveBudget(ctx, b, "external", one, 7, time.Minute); err != nil || wait != 0 {
		t.Error("window did not reopen")
	}
}
