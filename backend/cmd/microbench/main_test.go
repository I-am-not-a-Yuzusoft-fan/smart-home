package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"sync/atomic"
	"testing"
	"time"
)

func TestLoopbackOnlyFlags(t *testing.T) {
	for _, ports := range []string{"", "1", "18841,18841", "1,2,3", "18841,65536", "0,10", "18841,-21", "1,02", "18841,localhost:18842", "18841,127.0.0.1:18842", "http://127.0.0.1,12", "18841, 18842"} {
		if _, err := parseConfig([]string{"--ports", ports}); err == nil {
			t.Errorf("unsafe port value accepted %q", ports)
		}
	}
	for _, args := range [][]string{{"--duration", "0s"}, {"--duration", "2s", "--requests", "1"}, {"--homes", "4"}, {"--homes", "0"}, {"--workers", "0"}, {"--rate", "-2"}} {
		if _, err := parseConfig(args); err == nil {
			t.Errorf("invalid options accepted %v", args)
		}
	}
	for n := 1; n <= 3; n++ {
		c, err := parseConfig([]string{"--homes", strconv.Itoa(n), "--ports", "18841,18842", "--duration", "15m", "--rate", "8", "--failures"})
		if err != nil || c.Requests != 0 || !c.Failures || c.duration != 15*time.Minute || c.Homes != n {
			t.Errorf("unexpected configuration for %d homes", n)
		}
	}
}

func TestExplicitCookieNeverFollowsRedirectOrProxy(t *testing.T) {
	var forwarded, observed atomic.Bool
	second := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { forwarded.Store(true) }))
	defer second.Close()
	first := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if cookie, err := r.Cookie("session"); err == nil && cookie.Value == "fixture" {
			observed.Store(true)
		}
		http.Redirect(w, r, second.URL, http.StatusTemporaryRedirect)
	}))
	defer first.Close()
	port := func(s *httptest.Server) int { u, _ := url.Parse(s.URL); n, _ := strconv.Atoi(u.Port()); return n }
	c := newClient(config{Ports: [2]int{port(first), port(second)}, Workers: 1})
	defer c.http.CloseIdleConnections()
	tr := c.http.Transport.(*http.Transport)
	if tr.Proxy != nil {
		t.Fatal("proxy must be disabled")
	}
	if _, err := tr.DialContext(context.Background(), "tcp", "127.0.0.1:0"); err == nil || err.Error() != "loopback endpoints only" {
		t.Fatal("unexpected destination was not rejected locally")
	}
	r := c.do(context.Background(), 0, &http.Cookie{Name: "session", Value: "fixture", Secure: true}, "/api/items", nil)
	if r.status != 307 || forwarded.Load() || !observed.Load() {
		t.Fatalf("redirect boundary failed, got %d", r.status)
	}
}

func TestHistogramNearestRanksAndExpectedFailures(t *testing.T) {
	var h histogram
	for i := 100; i >= 1; i-- {
		h.add(time.Duration(i) * time.Millisecond)
	}
	if v := h.summary(); v.N != 100 || v.P50 != 50 || v.P95 != 95 || v.P99 != 99 {
		t.Fatalf("incorrect percentiles %+v", v)
	}
	for _, tc := range []struct {
		status   int
		code     string
		accepted bool
	}{{503, "DEVICE_UNAVAILABLE", true}, {503, "DEVICE_TIMEOUT", false}, {503, "INTERNAL", false}, {403, "DEVICE_UNAVAILABLE", false}} {
		b, _ := json.Marshal(map[string]any{"error": map[string]string{"code": tc.code}})
		if unavailable(response{status: tc.status, body: b}) != tc.accepted {
			t.Errorf("incorrect fault classification %v", tc)
		}
	}
}

func TestRejectsForeignFramesAndSequenceGaps(t *testing.T) {
	m := &monitor{home: &household{owns: map[string]bool{"own": true}}, last: map[string]sample{}, frames: 1}
	for _, raw := range []string{
		`{"v":1,"seq":1,"type":"state","payload":{"itemId":"foreign","capabilityKey":"on","value":true,"ts":"2026-12-01T12:00:00Z"}}`,
		`{"v":1,"seq":3,"type":"state","payload":{"itemId":"own","capabilityKey":"on","value":true,"ts":"2026-12-01T12:00:00Z"}}`,
	} {
		if m.consume([]byte(raw)) {
			t.Fatalf("invalid WS frame accepted")
		}
	}
	if m.invalid != 2 {
		t.Fatal("invalid frame count mismatch")
	}
}
