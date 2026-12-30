package api_test

import (
	"cmp"
	"context"
	"fmt"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Optional phase attribution for the P95 observation. Only durations and
// counts are logged. SQL arguments, results, names and IDs never leave the test.
type agentProbeKey struct{}
type agentStartKey struct{}
type agentLoadTracer struct{}
type agentProbe struct {
	mu          sync.Mutex
	wait, query time.Duration
	statements  map[string]int
	batches     int
	batched     int
}

func (agentLoadTracer) TraceAcquireStart(ctx context.Context, _ *pgxpool.Pool, _ pgxpool.TraceAcquireStartData) context.Context {
	return context.WithValue(ctx, agentStartKey{}, time.Now())
}

func (agentLoadTracer) TraceAcquireEnd(ctx context.Context, _ *pgxpool.Pool, _ pgxpool.TraceAcquireEndData) {
	if p, ok := ctx.Value(agentProbeKey{}).(*agentProbe); ok {
		p.mu.Lock()
		p.wait += time.Since(ctx.Value(agentStartKey{}).(time.Time))
		p.mu.Unlock()
	}
}

func (agentLoadTracer) TraceQueryStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	if p, ok := ctx.Value(agentProbeKey{}).(*agentProbe); ok {
		p.mu.Lock()
		p.statements[data.SQL]++
		p.mu.Unlock()
	}
	return context.WithValue(ctx, agentStartKey{}, time.Now())
}

func (agentLoadTracer) TraceQueryEnd(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryEndData) {
	finishAgentProbe(ctx)
}

func (agentLoadTracer) TraceBatchStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceBatchStartData) context.Context {
	if p, ok := ctx.Value(agentProbeKey{}).(*agentProbe); ok {
		p.mu.Lock()
		p.batches++
		p.batched += data.Batch.Len()
		for _, q := range data.Batch.QueuedQueries {
			p.statements[q.SQL]++
		}
		p.mu.Unlock()
	}
	return context.WithValue(ctx, agentStartKey{}, time.Now())
}

func (agentLoadTracer) TraceBatchQuery(context.Context, *pgx.Conn, pgx.TraceBatchQueryData) {}

func (agentLoadTracer) TraceBatchEnd(ctx context.Context, _ *pgx.Conn, _ pgx.TraceBatchEndData) {
	finishAgentProbe(ctx)
}

func finishAgentProbe(ctx context.Context) {
	if p, ok := ctx.Value(agentProbeKey{}).(*agentProbe); ok {
		p.mu.Lock()
		p.query += time.Since(ctx.Value(agentStartKey{}).(time.Time))
		p.mu.Unlock()
	}
}

func (p *agentProbe) summary() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	total := 0
	for _, n := range p.statements {
		total += n
	}
	return fmt.Sprintf("acquire=%s query=%s statements=%d repeated=%d batches=%d batched=%d",
		p.wait.Round(time.Microsecond), p.query.Round(time.Microsecond), total, total-len(p.statements), p.batches, p.batched)
}

func TestAgentTelemetryScopeBeforeBatch(t *testing.T) {
	t.Setenv("AGENT_LOAD_DIAGNOSTICS", "1")
	a := agentSetup(t, "latest")
	id := a.lamp(t)
	other := agentSetup(t, "latest")
	foreign := other.lamp(t)
	sofa := uuid.New()
	a.fixture(t, `INSERT INTO item (id,type_key,name,household_id) VALUES($1,'sofa','沙发',$2)`, sofa, a.home)

	check := func(target uuid.UUID, status int) {
		t.Helper()
		p := &agentProbe{statements: make(map[string]int)}
		ctx := context.WithValue(t.Context(), agentProbeKey{}, p)
		got := a.requestContext(ctx, "GET", "/api/agent/insights/"+target.String(), "")
		if got.Code != status {
			t.Fatalf("detail returned %d, want %d", got.Code, status)
		}
		p.mu.Lock()
		defer p.mu.Unlock()
		for sql := range p.statements {
			sql = strings.ToLower(sql)
			if strings.Contains(sql, "agent_memo") || strings.Contains(sql, "room_name") {
				t.Error("device detail should not load private notes or room labels")
			}
			if status != 200 && (strings.Contains(sql, "capability_state") ||
				strings.Contains(sql, "command_log") || strings.Contains(sql, "state_history")) {
				t.Error("telemetry was queried before authorizing a device")
			}
		}
		if status == 200 && (p.batches != 1 || p.batched != 3) {
			t.Errorf("expected one batch of three reads, got %d batches of %d reads", p.batches, p.batched)
		}
	}
	check(id, 403)
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"inventory":true}`, 200)
	check(sofa, 400)
	check(foreign, 404)
	check(id, 200)
	a.call(t, "DELETE", "/api/agent", "", 200)
	check(id, 403)
}

// Compare with a new pool in which only the connections are initialized.
// Do not issue any Agent query or reuse previously prepared statements.
func preconnectAgentPool(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	pool.Reset()
	began := time.Now()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	conns := make([]*pgxpool.Conn, int(pool.Config().MaxConns))
	var wg sync.WaitGroup
	for i := range conns {
		wg.Go(func() {
			c, err := pool.Acquire(ctx)
			if err != nil {
				t.Errorf("cannot initialize diagnostic connection %d", i)
				return
			}
			conns[i] = c
		})
	}
	wg.Wait()
	for _, c := range conns {
		if c != nil {
			c.Release()
		}
	}
	if t.Failed() {
		t.FailNow()
	}
	t.Logf("connection setup only: %d connections in %s", len(conns), time.Since(began).Round(time.Microsecond))
}

// Opt-in, in-process HTTP micro-deployment with a real test PostgreSQL pool.
// The latency includes authentication, authorization, SQL and JSON encoding.
// This measures no external network, Cloud Run startup or real device.
func TestAgentMicroLoad(t *testing.T) {
	if os.Getenv("RUN_AGENT_LOAD") != "1" {
		t.Skip("需设置 RUN_AGENT_LOAD=1")
	}
	const households, users, tabs = 3, 4, 2
	type reader struct {
		actor agentClient
		id    uuid.UUID
		name  string
	}
	var people []reader
	for home := 0; home < households; home++ {
		admin := agentSetup(t, "latest")
		id := admin.lamp(t)
		admin.fixture(t, `INSERT INTO item(type_key,name,household_id)
       SELECT CASE WHEN n<10 THEN 'lamp' ELSE 'sofa' END,'物品'||n::text,$1 FROM generate_series(1,19) n`, admin.home)
		for n := 0; n < users; n++ {
			a := admin
			if n > 0 {
				a.user = uuid.New()
				a.login(t, "member")
			}
			// Use the same HTTP handlers, authenticator and database pool for every tab.
			if len(people) > 0 {
				a.srv = people[0].actor.srv
			}
			a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"inventory":true,"learn":true,"memory":true,"reminders":true}`, 200)
			note := fmt.Sprintf("仅账号%d-%d", home, n)
			a.call(t, "PUT", "/api/agent/memory/"+id.String(), `{"minute":720,"note":"`+note+`"}`, 200)
			a.fixture(t, `UPDATE agent_profile SET learn_from=now()-interval '10 days' WHERE owner_id=$1`, a.user)
			a.fixture(t, `INSERT INTO command_log (household_id,item_id,request_id,capability_key,target,status,source,created_by,created_at)
          SELECT $1,i.id,gen_random_uuid(),'on','true','ok','manual',$2,
                 date_trunc('day',now()) - interval '1 day'*d + interval '12 hours'
          FROM item i CROSS JOIN generate_series(1,3) d WHERE i.household_id=$1 AND i.type_key='lamp'`, a.home, a.user)
			people = append(people, reader{a, id, note})
		}
	}
	pool := people[0].actor.pool
	diagnose := os.Getenv("AGENT_LOAD_DIAGNOSTICS") == "1"
	ready := os.Getenv("AGENT_LOAD_READY") == "1"
	pool.Reset()
	for _, stage := range []struct {
		name   string
		cycles int
	}{{"cold", 1}, {"warm", 10}, {"ready", 1}, {"preconnected", 1}, {"mixed", 1}} {
		var startup time.Duration
		if stage.name == "ready" {
			if !ready {
				continue
			}
			// main.go pings the pool before accepting traffic. Report this
			// separately from the original cold burst, including the ping cost.
			pool.Reset()
			at := time.Now()
			if err := pool.Ping(t.Context()); err != nil {
				t.Fatal("database readiness check failed")
			}
			startup = time.Since(at)
		}
		if stage.name == "preconnected" {
			if !diagnose {
				continue
			}
			preconnectAgentPool(t, pool)
		}
		mixed := stage.name == "mixed"
		if mixed {
			if !ready {
				continue
			}
			// Start the same three simulated lamps in the on state. Household
			// admins will switch them off while 24 tabs poll on a reset pool.
			for home := range households {
				p := people[home*users]
				p.actor.fixture(t, `UPDATE capability_state SET value='true' WHERE item_id=$1 AND capability_key='on'`, p.id)
			}
			pool.Reset()
		}
		total := households * users * tabs * stage.cycles * 3
		type metric struct {
			kind    int
			elapsed time.Duration
			valid   bool
			probe   *agentProbe
		}
		samples := make(chan metric, total)
		start := make(chan struct{})
		type receipt struct {
			person  reader
			id      uuid.UUID
			code    int
			elapsed time.Duration
		}
		var manual chan receipt
		if mixed {
			manual = make(chan receipt, households)
			for home := range households {
				p := people[home*users]
				go func() {
					id := uuid.New()
					body := `{"capabilityKey":"on","value":false,"requestId":"` + id.String() + `"}`
					<-start
					at := time.Now()
					res := p.actor.request("POST", "/api/items/"+p.id.String()+"/commands", body)
					manual <- receipt{p, id, res.Code, time.Since(at)}
				}()
			}
		}
		for index, person := range people {
			for range tabs {
				go func() {
					paths := [3]string{"/api/agent/tick", "/api/agent", "/api/agent/insights/" + person.id.String()}
					<-start
					for range stage.cycles {
						for offset := range paths {
							kind := (index + offset) % len(paths)
							path := paths[kind]
							ctx := context.Background()
							var probe *agentProbe
							if diagnose {
								probe = &agentProbe{statements: make(map[string]int)}
								ctx = context.WithValue(ctx, agentProbeKey{}, probe)
							}
							at := time.Now()
							res := person.actor.requestContext(ctx, "GET", path, "")
							elapsed := time.Since(at)
							data := res.Body.String()
							ok := res.Code == 200 && res.Header().Get("Cache-Control") == "no-store"
							switch kind {
							case 0:
								ok = ok && strings.Contains(data, `"poll":true`) && !strings.Contains(data, "仅账号")
							case 1:
								ok = ok && strings.Contains(data, person.name) && strings.Count(data, "仅账号") == 1 && strings.Count(data, `"habit":`) == 10
							case 2:
								ok = ok && strings.Contains(data, `"commandsOn":0`) && !strings.Contains(data, "仅账号")
							}
							samples <- metric{kind, elapsed, ok, probe}
						}
					}
				}()
			}
		}
		before := pool.Stat()
		began := time.Now()
		close(start)
		var values [3][]metric
		invalid := 0
		for range total {
			sample := <-samples
			if !sample.valid {
				invalid++
			}
			values[sample.kind] = append(values[sample.kind], sample)
		}
		elapsed := time.Since(began)
		var receipts []receipt
		if mixed {
			for range households {
				receipts = append(receipts, <-manual)
			}
		}
		after := pool.Stat()
		if mixed {
			var longest time.Duration
			for _, r := range receipts {
				longest = max(longest, r.elapsed)
				var committed bool
				err := pool.QueryRow(t.Context(), `SELECT count(*)=1 FROM command_log c
				    JOIN capability_state s ON s.item_id=c.item_id AND s.capability_key=c.capability_key
				    WHERE c.request_id=$1 AND c.household_id=$2 AND c.item_id=$3 AND c.created_by=$4
				    AND c.source='manual' AND c.status='ok' AND c.target='false' AND s.value='false'`,
					r.id, r.person.actor.home, r.person.id, r.person.actor.user).Scan(&committed)
				if r.code != 202 || err != nil || !committed {
					t.Errorf("mixed load control failed, status %d", r.code)
				}
			}
			t.Logf("mixed controls=%d max=%s", len(receipts), longest.Round(time.Microsecond))
		}
		if stage.name == "ready" {
			t.Logf("ready ping=%s before=%d ping+requests=%s", startup.Round(time.Microsecond),
				before.TotalConns(), (startup + elapsed).Round(time.Microsecond))
		}
		t.Logf("%s %d requests, %d invalid, %.2f req/s in %s; pool limit %d new=%d end=%d", stage.name, total, invalid, float64(total)/elapsed.Seconds(), elapsed, after.MaxConns(), after.NewConnsCount()-before.NewConnsCount(), after.TotalConns())
		for k, name := range []string{"tick", "dashboard", "insights"} {
			xs := values[k]
			slices.SortFunc(xs, func(a, b metric) int { return cmp.Compare(a.elapsed, b.elapsed) })
			index := func(p int) int { return (len(xs)*p+99)/100 - 1 }
			percentile := func(p int) time.Duration { return xs[index(p)].elapsed.Round(time.Microsecond) }
			t.Logf("%s n=%d p50=%s p95=%s p99=%s max=%s", name, len(xs), percentile(50), percentile(95), percentile(99), percentile(100))
			if diagnose {
				t.Logf("%s at p95: %s", name, xs[index(95)].probe.summary())
			}
		}
		if invalid > 0 {
			t.Fatalf("%d responses failed status, privacy or content checks", invalid)
		}
	}
}
