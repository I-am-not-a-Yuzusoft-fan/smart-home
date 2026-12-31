package api

import (
	"context"
	"errors"
	"testing"
	"testing/synctest"
	"time"
)

func TestModelQueueAdmission(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var q modelQueue
		hold := func() func() {
			release, err := q.acquire(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			return release
		}
		first, second := hold(), hold()
		ctx, cancel := context.WithCancel(t.Context())
		for i := 2; i < maxModelRequests; i++ {
			go func() {
				if release, err := q.acquire(ctx); release != nil || !errors.Is(err, context.Canceled) {
					t.Errorf("queued request escaped cancellation: %v", err)
				}
			}()
		}
		synctest.Wait()
		now := time.Now()
		if release, err := q.acquire(t.Context()); release != nil || err == nil || time.Since(now) != 0 {
			t.Fatal("overflow should be immediate")
		}
		cancel()
		synctest.Wait()
		if got := q.resident.Load(); got != 2 {
			t.Fatalf("cancelled requests still resident: %d", got)
		}
		if release, err := q.acquire(t.Context()); release != nil || !errors.Is(err, context.DeadlineExceeded) || time.Since(now) != 5*time.Second {
			t.Fatalf("unexpected wait %v, %v", time.Since(now), err)
		}
		first()
		second()
		hold()()
		if got := q.resident.Load(); got != 0 {
			t.Fatalf("model capacity leaked: %d", got)
		}
	})
}
