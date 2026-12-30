package api

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"testing/synctest"
	"time"
)

func TestAgentReadQueueRoutingAndDeadline(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		// Fake time advances only while both existing readers and the new
		// request are blocked. Verify the production timeout without sleeps.
		resume := make(chan struct{})
		defer close(resume)
		h := (&Server{}).limitAgentReads(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Hold") == "1" {
				<-resume
			}
			w.WriteHeader(http.StatusNoContent)
		}))
		for range 2 {
			r := httptest.NewRequest("GET", "/api/agent", nil)
			r.Header.Set("Hold", "1")
			go h.ServeHTTP(httptest.NewRecorder(), r)
		}
		synctest.Wait()
		for _, tc := range []struct {
			method, path string
			queued       bool
		}{
			{"GET", "/api/agent", true},
			{"GET", "/api/agent/tick?test=1", true},
			{"GET", "/api/agent/insights/123", true},
			{"GET", "/api/agents", false},
			{"GET", "/api/agent/tick/history", false},
			{"GET", "/api/agent/insights/", false},
			{"GET", "/api/agent/insights/123/events", false},
			{"GET", "/api/readyz", false},
			{"DELETE", "/api/agent", false},
			{"DELETE", "/api/agent/preview", false},
			{"PUT", "/api/agent/tools", false},
			{"POST", "/api/agent/confirm", false},
		} {
			w := httptest.NewRecorder()
			start := time.Now()
			h.ServeHTTP(w, httptest.NewRequest(tc.method, tc.path, nil))
			elapsed := time.Since(start)
			if tc.queued {
				if elapsed != 1500*time.Millisecond || w.Code != 503 || w.Header().Get("Retry-After") != "1" {
					t.Errorf("%s %s: expected bounded wait and rejection, got %d after %s", tc.method, tc.path, w.Code, elapsed)
				}
			} else if elapsed != 0 || w.Code != 204 {
				t.Errorf("%s %s: unexpected wait or rejection, got %d after %s", tc.method, tc.path, w.Code, elapsed)
			}
		}
	})
}
