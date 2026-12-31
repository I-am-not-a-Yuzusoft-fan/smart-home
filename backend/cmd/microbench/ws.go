package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"sync"
	"time"

	"github.com/coder/websocket"
)

type state struct {
	ID         string          `json:"itemId"`
	Capability string          `json:"capabilityKey"`
	Value      json.RawMessage `json:"value"`
	TS         time.Time       `json:"ts"`
}

type envelope struct {
	V       int             `json:"v"`
	Seq     uint64          `json:"seq"`
	Type    string          `json:"type"`
	Payload json.RawMessage `json:"payload"`
}
type snapshot struct {
	Items  []lamp  `json:"items"`
	States []state `json:"states"`
}

type sample struct {
	value   int
	version time.Time
	arrived time.Time
}

type wsSummary struct {
	Connections   int     `json:"connections"`
	Frames        int     `json:"frames"`
	Bytes         int64   `json:"payloadBytes"`
	InvalidFrames int     `json:"invalidFrames"`
	RemoteMarkers latency `json:"crossReplicaMarkerMs"`
	LocalMarkers  latency `json:"sameReplicaMarkerMs"`
	Delivery      latency `json:"brightnessCommitToReadMs"`
}

type monitor struct {
	conn     *websocket.Conn
	home     *household
	stopped  chan struct{}
	signals  chan struct{}
	mu       sync.Mutex
	last     map[string]sample
	frames   int
	bytes    int64
	invalid  int
	revoked  bool
	delivery histogram
}

func (s *scenario) connect(ctx context.Context, h *household, server int) (*monitor, error) {
	headers := make(http.Header)
	headers.Set("Cookie", h.cookie.String())
	headers.Set("Origin", "http://"+s.client.hosts[server])
	dial, stop := context.WithTimeout(ctx, 8*time.Second)
	defer stop()
	conn, resp, err := websocket.Dial(dial, "ws://"+s.client.hosts[server]+"/ws/state", &websocket.DialOptions{HTTPClient: s.client.http, HTTPHeader: headers})
	if err != nil {
		if resp != nil {
			if resp.Body != nil {
				resp.Body.Close()
			}
			return nil, failure("WS handshake", resp.StatusCode)
		}
		return nil, errors.New("WS connection failed")
	}
	conn.SetReadLimit(1 << 20)
	m := &monitor{conn: conn, home: h, stopped: make(chan struct{}), signals: make(chan struct{}, 1), last: map[string]sample{}}
	_, raw, err := conn.Read(dial)
	if err != nil || !m.consume(raw) {
		conn.CloseNow()
		return nil, errors.New("WS initial snapshot missing, incomplete or foreign")
	}
	go func() {
		defer close(m.stopped)
		for {
			_, raw, err := conn.Read(ctx)
			if ctx.Err() != nil {
				return
			}
			if err != nil {
				s.fail(errors.New("WS closed before logout"))
				return
			}
			if !m.consume(raw) {
				s.fail(errors.New("WS sequence, item scope or payload violation"))
				return
			}
			m.mu.Lock()
			revoked := m.revoked
			m.mu.Unlock()
			if revoked {
				return
			}
			select {
			case m.signals <- struct{}{}:
			default:
			}
		}
	}()
	return m, nil
}

func (m *monitor) consume(raw []byte) (ok bool) {
	now := time.Now()
	m.mu.Lock()
	defer m.mu.Unlock()
	defer func() {
		if !ok {
			m.invalid++
		}
	}()
	var env envelope
	if json.Unmarshal(raw, &env) != nil || env.V != 1 || env.Seq != uint64(m.frames) || (m.frames == 0 && env.Type != "snapshot") {
		return false
	}
	var rows []state
	switch env.Type {
	case "snapshot":
		var snap snapshot
		if json.Unmarshal(env.Payload, &snap) != nil || !m.home.validSnapshot(snap.States) {
			return false
		}
		rows = snap.States
	case "state":
		var single state
		if json.Unmarshal(env.Payload, &single) != nil {
			return false
		}
		rows = []state{single}
	case "access_changed":
		if !m.home.loggingOut.Load() {
			return false
		}
		m.revoked = true
	default:
		return false
	}
	for _, row := range rows {
		if !m.home.owns[row.ID] || row.TS.IsZero() {
			return false
		}
		if row.Capability != "brightness" {
			continue
		}
		prior := m.last[row.ID]
		if !row.TS.After(prior.version) {
			continue
		}
		var v int
		if json.Unmarshal(row.Value, &v) != nil || v < 0 || v > 100 {
			return false
		}
		m.last[row.ID] = sample{value: v, version: row.TS, arrived: now}
		if m.frames > 0 {
			m.delivery.add(now.Sub(row.TS))
		}
	}
	m.frames++
	m.bytes += int64(len(raw))
	return true
}

func (m *monitor) arrival(ctx context.Context, id string, value int, start time.Time) (time.Duration, error) {
	for {
		m.mu.Lock()
		sample := m.last[id]
		m.mu.Unlock()
		if sample.value == value && !sample.arrived.Before(start) {
			return sample.arrived.Sub(start), nil
		}
		select {
		case <-m.signals:
		case <-ctx.Done():
			return 0, errors.New("WS marker delivery timeout")
		case <-m.stopped:
			return 0, errors.New("WS stopped before marker")
		}
	}
}

func (s *scenario) finishSockets() {
	s.fail(nil)
	var collected histogram
	for _, h := range s.homes {
		for _, m := range h.monitors {
			if m == nil {
				continue
			}
			_ = m.conn.CloseNow()
			<-m.stopped
			s.result.WS.Connections++
			s.result.WS.Frames += m.frames
			s.result.WS.Bytes += m.bytes
			s.result.WS.InvalidFrames += m.invalid
			collected.merge(m.delivery)
		}
	}
	s.result.WS.Delivery = collected.summary()
	s.result.WS.RemoteMarkers = s.remote.summary()
	s.result.WS.LocalMarkers = s.local.summary()
}
