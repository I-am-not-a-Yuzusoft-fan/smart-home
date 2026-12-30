package api

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestSlowReceiverIsolatedFromOtherHome(t *testing.T) {
	hub := NewHub(nil)
	a, b := uuid.New(), uuid.New()
	closed, cancel := context.WithCancel(t.Context())
	defer cancel()
	lagging := &client{householdID: a, queue: make(chan StateEnvelope, 128), cancel: cancel}
	fast := &client{householdID: b, queue: make(chan StateEnvelope, 128), cancel: func() { t.Error("cancelled unrelated home") }}
	hub.conns.Store(lagging, struct{}{})
	hub.conns.Store(fast, struct{}{})
	start := time.Now()
	go func() {
		for n := 0; n < 129; n++ {
			hub.broadcast(a, "state", n)
		}
		hub.broadcast(b, "state", "current")
	}()
	select {
	case <-time.After(time.Second):
		t.Fatal("unread household blocked another household")
	case e := <-fast.queue:
		if e.Payload != "current" || len(fast.queue) != 0 {
			t.Fatal("received another household's message")
		}
		if closed.Err() == nil || len(lagging.queue) != 128 {
			t.Fatal("exhausted queue did not disconnect")
		}
		if _, present := hub.conns.Load(lagging); present {
			t.Fatal("lagging client remained connected")
		}
		t.Logf("slow household queue overflow to other household delivery %v", time.Since(start))
	}
}
