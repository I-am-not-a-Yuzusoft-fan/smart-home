package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
)

type household struct {
	cookie     *http.Cookie
	lamps      [lampsPerHome]string
	owns       map[string]bool
	monitors   [2]*monitor
	loggingOut atomic.Bool
}
type lamp struct {
	ID      string `json:"id"`
	TypeKey string `json:"typeKey"`
}

func (h *household) validItems(items []lamp) bool {
	if len(items) != lampsPerHome {
		return false
	}
	seen := make(map[string]bool, lampsPerHome)
	for _, item := range items {
		if item.TypeKey != "lamp" || !h.owns[item.ID] || seen[item.ID] {
			return false
		}
		seen[item.ID] = true
	}
	return true
}

func (h *household) validSnapshot(states []state) bool {
	seen := make(map[string]bool, lampsPerHome)
	for _, row := range states {
		if !h.owns[row.ID] {
			return false
		}
		if row.Capability == "brightness" {
			seen[row.ID] = true
		}
	}
	return len(seen) == lampsPerHome
}

type checks struct {
	Channel         string      `json:"channel"`
	Lamps           int         `json:"simulatedLamps"`
	Replays         int         `json:"sameIdAccepted"`
	Receipts        int         `json:"distinctReceipts"`
	Transitions     int         `json:"brightnessTransitions"`
	DeniedReads     int         `json:"crossHomeReadsDenied"`
	DeniedWrites    int         `json:"crossHomeWritesDenied"`
	ForbiddenStatus map[int]int `json:"crossHomeStatus"`
	RevokedHTTP     int         `json:"revokedCookieChecks"`
	RevokedWS       int         `json:"revokedConnections"`
}
type scenario struct {
	client        *localClient
	homes         []*household
	result        *report
	fail          context.CancelCauseFunc
	local, remote histogram
}
type command struct {
	RequestID string `json:"requestId"`
	Key       string `json:"capabilityKey"`
	Value     int    `json:"value"`
}

func brightness(v int) command {
	return command{RequestID: uuid.NewString(), Key: "brightness", Value: v}
}
func endpoint(id, suffix string) string { return "/api/items/" + id + "/" + suffix }
func confirmed(r response, c command) bool {
	var received struct {
		RequestID string
		Status    string
		Value     int
	}
	return r.status == 202 && json.Unmarshal(r.body, &received) == nil && received.Status == "ok" && received.RequestID == c.RequestID && received.Value == c.Value
}

func (s *scenario) exercise(parent context.Context, c config, code string) error {
	if c.Failures {
		s.result.Faults = &faultSummary{}
	}
	ctx, cancel := context.WithCancelCause(parent)
	s.fail = cancel
	defer s.finishSockets()
	s.result.Checks.ForbiddenStatus = map[int]int{}
	for server := 0; server < 2; server++ {
		var ready struct {
			Ready, Active bool
			Channel       string
		}
		r := s.client.do(ctx, server, nil, "/api/readyz", nil)
		if r.status != 200 || json.Unmarshal(r.body, &ready) != nil || !ready.Ready || !ready.Active {
			return failure("instance is not active and ready", r.status)
		}
		if ready.Channel != "stable" && ready.Channel != "latest" && ready.Channel != "experimental" {
			return errors.New("unknown release channel")
		}
		if server == 1 && s.result.Checks.Channel != ready.Channel {
			return errors.New("expected two instances of a single active channel")
		}
		s.result.Checks.Channel = ready.Channel
		var public struct {
			Demo                     bool
			RegistrationCodeRequired bool
		}
		r = s.client.do(ctx, server, nil, "/api/public/config", nil)
		if r.status != 200 || json.Unmarshal(r.body, &public) != nil || public.Demo || !public.RegistrationCodeRequired {
			return failure("a non-demo test group with registration protection is required", r.status)
		}
	}
	for i := 0; i < c.Homes; i++ {
		h, err := s.register(ctx, i, code)
		if err != nil {
			return err
		}
		s.homes = append(s.homes, h)
	}
	for _, h := range s.homes {
		for server := range h.monitors {
			m, err := s.connect(ctx, h, server)
			if err != nil {
				return err
			}
			h.monitors[server] = m
		}
	}
	for _, h := range s.homes {
		if err := s.verifyReplay(ctx, h); err != nil {
			return err
		}
		if err := s.verifyIsolation(ctx, h); err != nil {
			return err
		}
	}
	if c.Failures {
		for _, h := range s.homes {
			if err := s.verifyFaults(ctx, h); err != nil {
				return err
			}
		}
	}
	if err := s.markers(ctx, 0, 93); err != nil {
		return err
	}
	s.result.Load = s.load(ctx, c)
	if ctx.Err() != nil {
		return context.Cause(ctx)
	}
	if err := s.markers(ctx, 1, 94); err != nil {
		return err
	}
	if err := s.logout(ctx); err != nil {
		return err
	}
	if ctx.Err() != nil {
		return context.Cause(ctx)
	}
	if s.result.Load.Unexpected != 0 || s.result.Load.Success == 0 {
		return errors.New("load returned unexpected statuses, malformed responses or no successes")
	}
	return nil
}

func (s *scenario) register(ctx context.Context, n int, code string) (*household, error) {
	username := "bench_" + uuid.NewString()[:18]
	r := s.client.do(ctx, n%2, nil, "/api/auth/register", map[string]string{
		"username": username, "password": uuid.NewString() + uuid.NewString(), "role": "admin", "householdName": username, "groupCode": code,
	})
	if r.status != 201 || r.cookie == nil {
		return nil, failure("admin registration", r.status)
	}
	h := &household{cookie: r.cookie, owns: map[string]bool{}}
	var types []struct{ Key, Driver string }
	r = s.client.do(ctx, (n+1)%2, h.cookie, "/api/item-types", nil)
	if r.status != 200 || json.Unmarshal(r.body, &types) != nil {
		return nil, failure("simulator catalog", r.status)
	}
	simulated := false
	for _, typ := range types {
		if typ.Key == "lamp" {
			simulated = typ.Driver == "simulator"
			break
		}
	}
	if !simulated {
		return nil, errors.New("refusing to create a non-simulated lamp")
	}
	for j := range h.lamps {
		r = s.client.do(ctx, j%2, h.cookie, "/api/items", map[string]any{"typeKey": "lamp", "name": fmt.Sprintf("bench-lamp-%d", j), "x": 50 + 50*j, "y": 50})
		var item lamp
		if r.status != 201 || json.Unmarshal(r.body, &item) != nil || item.TypeKey != "lamp" || uuid.Validate(item.ID) != nil || h.owns[item.ID] {
			return nil, failure("create simulated lamp", r.status)
		}
		h.lamps[j] = item.ID
		h.owns[item.ID] = true
		s.result.Checks.Lamps++
	}
	return h, nil
}

// Observe one committed receipt and one transition from both sides. The
// control-layer spy test separately counts actual adapter invocations.
func (s *scenario) verifyReplay(ctx context.Context, h *household) error {
	id := h.lamps[0]
	const clients = 20
	for range 20 {
		cmd := brightness(92)
		statuses := make(chan response, clients)
		start := make(chan struct{})
		for i := 0; i < clients; i++ {
			go func() { <-start; statuses <- s.client.do(ctx, i%2, h.cookie, endpoint(id, "commands"), cmd) }()
		}
		close(start)
		accepted, failed := 0, 0
		for range clients {
			r := <-statuses
			if confirmed(r, cmd) {
				accepted++
			} else if s.result.Config.Failures && unavailable(r) {
				failed++
			}
		}
		if accepted != clients && failed != clients {
			return errors.New("concurrent replies disagreed for one idempotency key")
		}
		r := s.client.do(ctx, 1, h.cookie, "/api/command-logs?limit=40", nil)
		var logs []struct{ RequestID, ItemID, Status string }
		if r.status != 200 || json.Unmarshal(r.body, &logs) != nil {
			return failure("receipt lookup", r.status)
		}
		expected := "ok"
		if failed > 0 {
			expected = "failed"
		}
		matches := 0
		for _, row := range logs {
			if row.RequestID == cmd.RequestID && row.ItemID == id && row.Status == expected {
				matches++
			}
		}
		if matches != 1 {
			return errors.New("expected exactly one matching command receipt")
		}
		r = s.client.do(ctx, 0, h.cookie, endpoint(id, "history"), nil)
		var history []state
		if r.status != 200 || json.Unmarshal(r.body, &history) != nil {
			return failure("transition history", r.status)
		}
		observed := 0
		for _, v := range history {
			if v.ID != id {
				return errors.New("foreign history entry")
			}
			if v.Capability == "brightness" && string(v.Value) == "92" {
				observed++
			}
		}
		if failed > 0 {
			if observed != 0 {
				return errors.New("failed concurrent command changed history")
			}
			s.result.Faults.ConcurrentRejected += failed
			continue
		}
		if observed != 1 {
			return errors.New("expected exactly one brightness transition")
		}
		s.result.Checks.Receipts++
		s.result.Checks.Transitions++
		s.result.Checks.Replays += accepted
		return nil
	}
	return errors.New("no successful concurrent marker after 20 attempts")
}

func (s *scenario) verifyIsolation(ctx context.Context, h *household) error {
	for _, target := range s.homes {
		if h == target {
			continue
		}
		for server := range h.monitors {
			for _, path := range []string{"states", "history", "safety", "commands"} {
				var body any
				if path == "commands" {
					body = brightness(91)
				}
				r := s.client.do(ctx, server, h.cookie, endpoint(target.lamps[0], path), body)
				if r.status != 403 && r.status != 404 {
					return failure("foreign household "+path+" must be denied", r.status)
				}
				s.result.Checks.ForbiddenStatus[r.status]++
				if body == nil {
					s.result.Checks.DeniedReads++
				} else {
					s.result.Checks.DeniedWrites++
				}
			}
		}
	}
	return nil
}

// Markers use levels the regular load never sends. Wait for both the local
// event and the other process's reconciliation snapshot, before and after load.
func (s *scenario) markers(ctx context.Context, writer, value int) error {
	type marker struct {
		id   string
		at   time.Time
		home *household
	}
	sent := make([]marker, 0, len(s.homes))
	for _, h := range s.homes {
		m := marker{id: h.lamps[1], home: h}
		for attempt := 0; ; attempt++ {
			cmd := brightness(value)
			m.at = time.Now()
			r := s.client.do(ctx, writer, h.cookie, endpoint(m.id, "commands"), cmd)
			if confirmed(r, cmd) {
				break
			}
			if !s.result.Config.Failures || !unavailable(r) || attempt >= 19 {
				return failure("marker write", r.status)
			}
			s.result.Faults.MarkerFailures++
		}
		sent = append(sent, m)
	}
	wait, done := context.WithTimeout(ctx, 7*time.Second)
	defer done()
	for _, m := range sent {
		for server, stream := range m.home.monitors {
			elapsed, err := stream.arrival(wait, m.id, value, m.at)
			if err != nil {
				return err
			}
			if server == writer {
				s.local.add(elapsed)
			} else {
				s.remote.add(elapsed)
			}
		}
	}
	return nil
}

func (s *scenario) logout(ctx context.Context) error {
	for _, h := range s.homes {
		h.loggingOut.Store(true)
		r := s.client.do(ctx, 0, h.cookie, "/api/auth/logout", struct{}{})
		if r.status != 204 {
			return failure("logout", r.status)
		}
		// Deliberately replay the original cookie. Merely clearing a jar does
		// not establish that the server invalidated the old session.
		for server := range h.monitors {
			for _, write := range []bool{false, true} {
				path := "/api/auth/me"
				var payload any
				if write {
					path = endpoint(h.lamps[0], "commands")
					payload = brightness(90)
				}
				r = s.client.do(ctx, server, h.cookie, path, payload)
				if r.status != 401 {
					return failure("revoked session still usable", r.status)
				}
				s.result.Checks.RevokedHTTP++
			}
		}
	}
	wait, done := context.WithTimeout(ctx, 6*time.Second)
	defer done()
	for _, h := range s.homes {
		for _, stream := range h.monitors {
			select {
			case <-stream.stopped:
				if !stream.revoked {
					return errors.New("revocation was not observed on a WS connection")
				}
				s.result.Checks.RevokedWS++
			case <-wait.Done():
				return errors.New("WS session remained live after logout")
			}
		}
	}
	return nil
}
