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
	return fmt.Sprintf("acquire=%s query=%s statements=%d repeated=%d",
		p.wait.Round(time.Microsecond), p.query.Round(time.Microsecond), total, total-len(p.statements))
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
	pool.Reset()
	for _, stage := range []struct {
		name   string
		cycles int
	}{{"cold", 1}, {"warm", 10}, {"preconnected", 1}} {
		if stage.name == "preconnected" {
			if !diagnose {
				break
			}
			preconnectAgentPool(t, pool)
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
		after := pool.Stat()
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
