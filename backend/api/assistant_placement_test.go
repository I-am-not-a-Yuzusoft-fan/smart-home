package api_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"
)

func (a *agentClient) checkedEdit(t *testing.T, method, path, body string, want int) string {
	t.Helper()
	rev := a.request("GET", "/api/plan", "").Header().Get("X-Plan-Revision")
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	a.authorize(req)
	req.Header.Set("X-Agent-Editor", "1")
	req.Header.Set("X-Plan-Revision", rev)
	w := httptest.NewRecorder()
	a.srv.ServeHTTP(w, req)
	if w.Code != want {
		t.Fatalf("%s %s expected %d, got %d: %s", method, path, want, w.Code, w.Body.String())
	}
	return w.Body.String()
}

func TestAssistantPlacementChecks(t *testing.T) {
	a := agentSetup(t, "latest")
	a.conversationFixture(t)
	var h string
	if err := a.pool.QueryRow(context.Background(), "SELECT polygon_hash FROM room_name WHERE household_id=$1", a.home).Scan(&h); err != nil {
		t.Fatal(err)
	}
	const path = "/api/items"
	bed := `{"name":"客厅床","typeKey":"bed","x":110,"y":140,"roomHash":"` + h + `"}`
	// A point inside the room can still land on the coffee table.
	if got := a.checkedEdit(t, "POST", path, bed, 400); !strings.Contains(got, "重叠") {
		t.Fatal(got)
	}
	a.checkedEdit(t, "POST", path, `{"name":"角落床","typeKey":"bed","x":404,"y":160}`, 400)
	a.checkedEdit(t, "POST", path, `{"name":"外面床","typeKey":"bed","x":700,"y":160}`, 400)
	a.checkedEdit(t, "POST", path, `{"name":"坏引用","typeKey":"bed","x":0,"y":0,"placement":{"nearId":"`+uuid.NewString()+`"}}`, 404)
	var created struct {
		ID, RoomHash string
		X, Y         float64
	}
	body := `{"name":"新净化器","typeKey":"purifier","x":0,"y":0,"roomHash":"` + h + `","placement":{"relation":"bottomRight","againstWall":true}}`
	raw := a.checkedEdit(t, "POST", path, body, 201)
	if json.Unmarshal([]byte(raw), &created) != nil || created.ID == "" || created.X < 430 || created.Y < 330 || created.RoomHash != h {
		t.Fatal(raw)
	}
	item := path + "/" + created.ID
	a.checkedEdit(t, "PATCH", item, `{"x":115,"y":145}`, 400)
	a.checkedEdit(t, "PATCH", item, `{"rotation":180}`, 200)
	a.checkedEdit(t, "POST", "/api/plan/selection", fmt.Sprintf(`{"version":2,"action":"move","itemIds":[%q],"wallIds":[],"x":%f,"y":%f}`, created.ID, 115-created.X, 145-created.Y), 400)
	var ok bool
	err := a.pool.QueryRow(context.Background(), `SELECT x=$2 AND y=$3 AND rotation=180 AND room_hash=$4 FROM item WHERE id=$1`, created.ID, created.X, created.Y, h).Scan(&ok)
	if err != nil || !ok {
		t.Fatalf("unexpected furniture change: %v", err)
	}
}
