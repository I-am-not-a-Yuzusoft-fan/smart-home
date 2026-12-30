package main

import (
	"context"
	"encoding/json"
	"slices"
	"strings"
	"sync"
	"time"
)

// Round up to 100 microseconds to bound memory on long runs. Percentiles use
// nearest rank; rejected requests are not mixed into successful read/write times.
type histogram struct {
	bins map[int]int
	n    int
}

type latency struct {
	N   int     `json:"n"`
	P50 float64 `json:"p50"`
	P95 float64 `json:"p95"`
	P99 float64 `json:"p99"`
}

func (h *histogram) add(t time.Duration) {
	if h.bins == nil {
		h.bins = make(map[int]int)
	}
	const unit = 100 * time.Microsecond
	bucket := int((max(t, 0) + unit - 1) / unit)
	h.bins[bucket]++
	h.n++
}
func (h *histogram) merge(other histogram) {
	if h.bins == nil {
		h.bins = make(map[int]int)
	}
	for k, n := range other.bins {
		h.bins[k] += n
	}
	h.n += other.n
}
func (h histogram) summary() latency {
	keys := make([]int, 0, len(h.bins))
	for k := range h.bins {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	p := func(percent int) float64 {
		remaining := (h.n*percent + 99) / 100
		for _, k := range keys {
			remaining -= h.bins[k]
			if remaining <= 0 {
				return float64(k) / 10
			}
		}
		return 0
	}
	return latency{h.n, p(50), p(95), p(99)}
}

type loadSummary struct {
	Seconds        float64            `json:"seconds"`
	RPS            float64            `json:"requestsPerSecond"`
	SuccessfulRPS  float64            `json:"successPerSecond"`
	Count          int                `json:"requests"`
	Success        int                `json:"success"`
	DeviceFailures int                `json:"expectedDeviceFailures"`
	FailureLatency latency            `json:"deviceFailureMs"`
	Conflict       int                `json:"conflicts"`
	Reasons        map[string]int     `json:"conflictReasons"`
	Unexpected     int                `json:"unexpected"`
	HTTP           map[int]int        `json:"httpStatus"`
	PerHome        []int              `json:"requestsPerHome"`
	PerInstance    [2]int             `json:"requestsPerInstance"`
	Failures       map[string]int     `json:"unexpectedByOperation,omitempty"`
	Bytes          int64              `json:"responseBodyBytes"`
	All            latency            `json:"latencyMs"`
	Reads          latency            `json:"successfulReadMs"`
	Writes         latency            `json:"successfulWriteMs"`
	Rejected       latency            `json:"conflictMs"`
	Operations     map[string]latency `json:"successfulByOperationMs"`
}

type observation struct {
	home, server                   int
	op, reason                     string
	status, bytes                  int
	success, conflict, unavailable bool
	elapsed                        time.Duration
}

// Only label recognized refusals. Unknown responses never copy names,
// device details, timestamps or other free text into measurement reports.
func conflictReason(body []byte) string {
	var problem struct {
		Error struct{ Code, Message string }
	}
	if json.Unmarshal(body, &problem) != nil || problem.Error.Code != "CONFLICT" {
		return ""
	}
	switch problem.Error.Message {
	case "设备正在处理另一项操作或绑定已变更，请先刷新":
		return "busyOrRebound"
	case "设备已有较新的操作，旧请求已跳过":
		return "superseded"
	case "设备状态已变化，请刷新并重新确认":
		return "staleState"
	case "设备调节队列已满，请稍后刷新并重新确认":
		return "queueFull"
	case "设备调节等待超时，请刷新并重新确认":
		return "waitExpired"
	case "请求号已被使用，请核对原操作":
		return "reusedID"
	}
	if strings.HasPrefix(problem.Error.Message, "设备正在使用，保护期至 ") {
		return "protected"
	}
	return "other"
}

func (s *scenario) request(ctx context.Context, i int) observation {
	home := i % len(s.homes)
	ordinal := i / len(s.homes)
	h := s.homes[home]
	server := (ordinal + home) % 2
	// Shift a ten-request cycle to exercise each operation on both processes.
	kind := (ordinal + (ordinal/10)*3 + home) % 10
	id := h.lamps[(ordinal/10+3*kind)%lampsPerHome]
	op, path := "states", endpoint(id, "states")
	var payload any
	var cmd command
	switch kind {
	case 0, 5:
		op, path = "wall", "/api/wall/snapshot"
	case 2, 7:
		op, path = "items", "/api/items"
	case 1, 4, 8:
		op, path = "brightness", endpoint(id, "commands")
		cmd = brightness(2 + (ordinal*7+home)%84)
		payload = cmd
	}
	start := time.Now()
	r := s.client.do(ctx, server, h.cookie, path, payload)
	o := observation{home: home, server: server, op: op, status: r.status, bytes: len(r.body), elapsed: time.Since(start)}
	if op == "brightness" {
		o.success = confirmed(r, cmd)
		o.unavailable = s.result.Config.Failures && unavailable(r)
		if r.status == 409 {
			o.reason = conflictReason(r.body)
			o.conflict = o.reason != ""
		}
		return o
	}
	if r.status != 200 {
		return o
	}
	switch op {
	case "states":
		var rows []state
		if json.Unmarshal(r.body, &rows) != nil {
			return o
		}
		for _, v := range rows {
			if v.ID != id {
				o.success = false
				return o
			}
			if v.Capability == "brightness" {
				var level int
				o.success = json.Unmarshal(v.Value, &level) == nil && level >= 0 && level <= 100
			}
		}
	case "items":
		var items []lamp
		o.success = json.Unmarshal(r.body, &items) == nil && h.validItems(items)
	case "wall":
		var snap snapshot
		o.success = json.Unmarshal(r.body, &snap) == nil && h.validItems(snap.Items) && h.validSnapshot(snap.States)
	}
	return o
}

func (s *scenario) load(ctx context.Context, c config) loadSummary {
	stats := loadSummary{Reasons: map[string]int{}, HTTP: map[int]int{}, Failures: map[string]int{}, PerHome: make([]int, c.Homes), Operations: map[string]latency{}}
	var all, reads, writes, rejected, deviceFailures histogram
	perOp := map[string]*histogram{}
	jobs := make(chan int)
	observations := make(chan observation, c.Workers)
	var wg sync.WaitGroup
	for range c.Workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range jobs {
				observations <- s.request(ctx, i)
			}
		}()
	}
	start := time.Now()
	go func() {
		defer close(jobs)
		schedule := ctx
		if c.duration > 0 {
			var cancel context.CancelFunc
			schedule, cancel = context.WithDeadline(ctx, start.Add(c.duration))
			defer cancel()
		}
		var tick *time.Ticker
		if c.Rate > 0 {
			tick = time.NewTicker(time.Second / time.Duration(c.Rate))
			defer tick.Stop()
		}
		for i := 0; c.Requests == 0 || i < c.Requests; i++ {
			if tick != nil && i > 0 {
				select {
				case <-schedule.Done():
					return
				case <-tick.C:
				}
			}
			if schedule.Err() != nil || c.duration > 0 && time.Since(start) >= c.duration {
				return
			}
			select {
			case jobs <- i:
			case <-schedule.Done():
				return
			}
		}
	}()
	go func() { wg.Wait(); close(observations) }()
	for o := range observations {
		stats.Count++
		stats.HTTP[o.status]++
		stats.PerHome[o.home]++
		stats.PerInstance[o.server]++
		stats.Bytes += int64(o.bytes)
		all.add(o.elapsed)
		switch {
		case o.success:
			stats.Success++
			if o.op == "brightness" {
				writes.add(o.elapsed)
			} else {
				reads.add(o.elapsed)
			}
			if perOp[o.op] == nil {
				perOp[o.op] = &histogram{}
			}
			perOp[o.op].add(o.elapsed)
		case o.unavailable:
			stats.DeviceFailures++
			deviceFailures.add(o.elapsed)
		case o.conflict:
			stats.Conflict++
			stats.Reasons[o.reason]++
			rejected.add(o.elapsed)
		default:
			stats.Unexpected++
			stats.Failures[o.op]++
		}
	}
	stats.Seconds = time.Since(start).Seconds()
	stats.RPS = float64(stats.Count) / stats.Seconds
	stats.SuccessfulRPS = float64(stats.Success) / stats.Seconds
	stats.All = all.summary()
	stats.Reads = reads.summary()
	stats.Writes = writes.summary()
	stats.Rejected = rejected.summary()
	stats.FailureLatency = deviceFailures.summary()
	for op, times := range perOp {
		stats.Operations[op] = times.summary()
	}
	return stats
}
