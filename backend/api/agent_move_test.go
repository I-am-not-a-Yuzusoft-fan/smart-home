package api_test

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/google/uuid"
)

// Imported lamps can be moved even without a live vendor connection. Only
// layout fields may change. An existing binding is never a placement tool.
func TestAgentMoveExistingTableLamp(t *testing.T) {
	for _, key := range []string{"mijia_desk_lamp", "homekit_desk_lamp", "desk_lamp", "lamp"} {
		t.Run(key, func(t *testing.T) {
			a := agentSetup(t, "latest")
			const preview = "/api/agent/plan/preview"
			const apply = "/api/agent/plan"
			a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"trace":true,"inventory":true,"import":true}`, 200)
			room := `{"version":1,"automatic":true,"walls":[],"room":{"name":"客厅","kind":"living","widthCm":500,"depthCm":400}}`
			var r struct{ Draft json.RawMessage }
			if err := json.Unmarshal([]byte(a.call(t, "POST", preview, room, 200)), &r); err != nil {
				t.Fatal(err)
			}
			draft := string(r.Draft)
			save := func(body string) {
				t.Helper()
				a.call(t, "GET", "/api/plan", "", 200)
				p := a.call(t, "POST", preview, body, 200)
				execute := `{"token":"` + dotToken(t, p) + `",` + body[1:]
				a.call(t, "POST", apply, execute, 200)
				a.call(t, "POST", apply, execute, 409)
			}
			save(draft)
			lamp, table, overhead := uuid.New(), uuid.New(), uuid.New()
			a.fixture(t, `INSERT INTO item(id,household_id,type_key,name,x,y,attrs) VALUES
				($1,$2,$3,'米家智能台灯',128,200,'{"marker":"keep"}'),($4,$2,'table','茶几',115,145,'{}'),
				($5,$2,'ceiling_light','客厅主灯',200,150,'{}')`, lamp, a.home, key, table, overhead)
			a.fixture(t, `INSERT INTO capability_state(item_id,capability_key,value,source,updated_at) VALUES($1,'on','false','manual',now())`, lamp)
			onto := func(from, to uuid.UUID, version int) string {
				return fmt.Sprintf(`{"version":%d,"move":{"itemId":%q,"ontoId":%q}}`, version, from, to)
			}
			check := func(x, y float64) {
				t.Helper()
				var ok bool
				err := a.pool.QueryRow(context.Background(), `SELECT i.x=$2 AND i.y=$3 AND i.attrs->>'marker'='keep' AND i.room_hash IS NOT NULL
				AND (SELECT value='false'::jsonb FROM capability_state WHERE item_id=$1 AND capability_key='on')
				AND NOT EXISTS(SELECT FROM command_log WHERE household_id=i.household_id)
				FROM item i WHERE i.id=$1`, lamp, x, y).Scan(&ok)
				if err != nil || !ok {
					t.Fatalf("expected unchanged device and lamp at %v,%v: %v", x, y, err)
				}
			}
			a.call(t, "POST", preview, onto(overhead, table, 2), 400)
			a.call(t, "POST", preview, onto(lamp, overhead, 2), 400)
			save(onto(lamp, table, 2))
			a.call(t, "POST", preview, onto(lamp, uuid.New(), 2), 404)
			check(115, 145)
			if p := a.call(t, "POST", preview, onto(lamp, table, 2), 200); !strings.Contains(p, "已在") || strings.Contains(p, "token") {
				t.Fatal(p)
			}
			save(fmt.Sprintf(`{"version":2,"move":{"itemId":%q,"dx":30}}`, table))
			check(145, 145)
			save(fmt.Sprintf(`{"version":2,"move":{"itemId":%q,"dx":12}}`, lamp))
			save(fmt.Sprintf(`{"version":2,"move":{"itemId":%q,"dy":20}}`, table))
			check(157, 165)
		})
	}
}
