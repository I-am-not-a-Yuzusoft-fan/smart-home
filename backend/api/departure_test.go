package api_test

import (
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestDepartureOnlyPermitsReviewedSimulatedLamp(t *testing.T) {
	h, p := multiServer(t)
	a := newAccount(t, h, p, "admin")
	id := placeForTest(t, p, a, "living")
	ctx := t.Context()
	setup := func(q string, args ...any) {
		t.Helper()
		if _, e := p.Exec(ctx, q, args...); e != nil {
			t.Fatal(e)
		}
	}
	setup(`INSERT INTO room_name(household_id,polygon_hash,name,kind) VALUES($1,'living','客厅','living')`, a.HouseholdID)
	stamp := time.Now().UTC().Truncate(time.Microsecond).Add(-time.Hour)
	setup(`INSERT INTO capability_state(item_id,capability_key,value,source,updated_at) VALUES ($1,'on','true','device',$2)`, id, stamp)
	send := func(room string, stamp time.Time, value bool, want int) {
		t.Helper()
		input := fmt.Sprintf(`{"requestId":%q,"capabilityKey":"on","value":%t,"departureRoomHash":%q,"expectedUpdatedAt":%q}`, uuid.NewString(), value, room, stamp.Format(time.RFC3339Nano))
		w := do(t, h, "POST", "/api/items/"+id+"/commands", input, a.session)
		if w.Code != want {
			t.Errorf("离家关灯 %q = %d, want %d: %s", room, w.Code, want, w.Body.String())
		}
	}
	send("living", stamp, false, 403) // binding present
	setup(`UPDATE item SET attrs='{}' WHERE id=$1`, id)
	send("living", stamp, true, 403)
	send("study", stamp, false, 409)
	send("living", stamp.Add(time.Second), false, 409)
	setup(`INSERT INTO control_guard(item_id,capability_key,hold_owner,hold_until) VALUES($1,'on',$2,now()+interval '1 hour')`, id, a.ID)
	send("living", stamp, false, 409)
	setup(`UPDATE control_guard SET hold_until=NULL,hold_owner=NULL,manual_at=now(),manual_owner=$2 WHERE item_id=$1`, id, a.ID)
	send("living", stamp, false, 409)
	setup(`DELETE FROM control_guard WHERE item_id=$1`, id)
	send("living", stamp, false, 202)
	var state string
	var sent int
	if err := p.QueryRow(ctx, `SELECT value::text,(SELECT count(*) FROM command_log WHERE item_id=$1 AND status='ok') FROM capability_state WHERE item_id=$1 AND capability_key='on'`, id).Scan(&state, &sent); err != nil || state != "false" || sent != 1 {
		t.Fatalf("final=%q successes=%d err=%v", state, sent, err)
	}
}
