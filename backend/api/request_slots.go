package api

import (
	"context"
	"sync"
	"sync/atomic"
	"time"
)

// requestSlots limits one kind of work per replica.
// A cold burst should not open the whole pool or starve device receipts.
// The database still makes all authorization and quota decisions.
type requestSlots struct {
	init  sync.Once
	slots chan struct{}
}

func (q *requestSlots) acquire(ctx context.Context) (func(), error) {
	q.init.Do(func() { q.slots = make(chan struct{}, 2) })
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case q.slots <- struct{}{}:
		if err := ctx.Err(); err != nil {
			<-q.slots
			return nil, err
		}
		return func() { <-q.slots }, nil
	}
}

// One replica serves up to three households. Bound resident request bodies
// during a burst (3 homes x 4 members x 2 tabs), independently of the two
// actual upstream calls. Wait outside of any DB transaction. The handler
// still has its 22s inference budget within the 30s HTTP write timeout.
const maxModelRequests = 24

type modelQueue struct {
	active   requestSlots
	resident atomic.Int32
}

func (q *modelQueue) acquire(ctx context.Context) (func(), error) {
	if q.resident.Add(1) > maxModelRequests {
		q.resident.Add(-1)
		return nil, context.DeadlineExceeded
	}
	wait, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	release, err := q.active.acquire(wait)
	if err != nil {
		q.resident.Add(-1)
		return nil, err
	}
	return func() {
		release()
		q.resident.Add(-1)
	}, nil
}
