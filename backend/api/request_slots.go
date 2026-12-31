package api

import (
	"context"
	"sync"
)

// requestSlots limits one kind of short, database-bound work per replica.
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
