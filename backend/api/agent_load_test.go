package api_test

import (
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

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
	people[0].actor.pool.Reset()
	for _, stage := range []struct {
		name   string
		cycles int
	}{{"cold", 1}, {"warm", 10}} {
		total := households * users * tabs * stage.cycles * 3
		type metric struct {
			kind    int
			elapsed time.Duration
			valid   bool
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
							at := time.Now()
							res := person.actor.request("GET", path, "")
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
							samples <- metric{kind, elapsed, ok}
						}
					}
				}()
			}
		}
		began := time.Now()
		close(start)
		var values [3][]time.Duration
		invalid := 0
		for range total {
			sample := <-samples
			if !sample.valid {
				invalid++
			}
			values[sample.kind] = append(values[sample.kind], sample.elapsed)
		}
		elapsed := time.Since(began)
		t.Logf("%s %d requests, %d invalid, %.2f req/s in %s; pool limit %d", stage.name, total, invalid, float64(total)/elapsed.Seconds(), elapsed, people[0].actor.pool.Config().MaxConns)
		for k, name := range []string{"tick", "dashboard", "insights"} {
			xs := values[k]
			slices.Sort(xs)
			percentile := func(p int) time.Duration { return xs[(len(xs)*p+99)/100-1].Round(time.Microsecond) }
			t.Logf("%s n=%d p50=%s p95=%s p99=%s max=%s", name, len(xs), percentile(50), percentile(95), percentile(99), percentile(100))
		}
		if invalid > 0 {
			t.Fatalf("%d responses failed status, privacy or content checks", invalid)
		}
	}
}
