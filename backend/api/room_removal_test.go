package api_test

import (
	"encoding/json"
	"fmt"
	"slices"
	"testing"

	"github.com/google/uuid"
)

const livingWalls = `{"ax":0,"ay":0,"bx":500,"by":0},{"ax":500,"ay":0,"bx":500,"by":400},{"ax":500,"ay":400,"bx":0,"by":400},{"ax":0,"ay":400,"bx":0,"by":0}`

func roomPlan(t *testing.T, a *agentClient) planBody {
	t.Helper()
	return decodePlan(t, []byte(a.call(t, "GET", "/api/plan", "", 200)))
}

func livingPlan(t *testing.T, a *agentClient, extra string) planBody {
	t.Helper()
	current := roomPlan(t, a)
	raw := a.call(t, "PUT", "/api/plan", fmt.Sprintf(`{"version":%d,"walls":[%s%s]}`, current.Version, livingWalls, extra), 200)
	p := decodePlan(t, []byte(raw))
	if len(p.Rooms) == 0 || p.Rooms[0].Name != nil || p.Rooms[0].Kind != nil {
		t.Fatalf("重绘继承了已删除房间的配置: %+v", p.Rooms)
	}
	a.call(t, "PATCH", "/api/rooms/"+p.Rooms[0].Hash, `{"name":"客厅","kind":"living"}`, 200)
	return roomPlan(t, a)
}

func expectRemoved(t *testing.T, a *agentClient, hash string) planBody {
	t.Helper()
	p := roomPlan(t, a)
	var removed bool
	err := a.pool.QueryRow(t.Context(), `SELECT NOT EXISTS (SELECT 1 FROM room_name WHERE household_id=$1 AND polygon_hash=$2) AND NOT EXISTS (SELECT 1 FROM item WHERE household_id=$1 AND room_hash=$2)`, a.home, hash).Scan(&removed)
	if err != nil || !removed || len(p.StaleRooms) != 0 || roomByHash(p, hash) != nil {
		t.Fatalf("旧房间未清理 removed=%t stale=%+v err=%v", removed, p.StaleRooms, err)
	}
	return p
}

func TestRoomRemovalAndUndo(t *testing.T) {
	a := agentSetup(t, "latest")
	other := agentSetup(t, "latest")
	livingPlan(t, &other, "")
	p := livingPlan(t, &a, "")
	hash := p.Rooms[0].Hash
	lamp := a.lamp(t)
	a.fixture(t, "UPDATE item SET room_hash=$1 WHERE household_id=$2 AND id=$3", hash, a.home, lamp)
	a.page = uuid.New() // independent page after the test fixture added a device
	p = roomPlan(t, &a)
	ids := []string{}
	for _, w := range p.Walls {
		ids = append(ids, w.ID)
	}
	encoded, _ := json.Marshal(ids)
	drop := fmt.Sprintf(`{"action":"delete","wallIds":%s,"version":%d}`, encoded, p.Version)
	a.call(t, "POST", "/api/plan/selection", drop, 200)
	expectRemoved(t, &a, hash)
	if before := roomPlan(t, &other); len(before.Rooms) != 1 || before.Rooms[0].Name == nil || *before.Rooms[0].Name != "客厅" {
		t.Fatal("误清除其他家庭")
	}
	a.call(t, "POST", "/api/plan/history", `{"action":"undo"}`, 204)
	restored := roomPlan(t, &a)
	r := roomByHash(restored, hash)
	if r == nil || r.Name == nil || *r.Name != "客厅" || r.Kind == nil || *r.Kind != "living" {
		t.Fatalf("撤销未恢复配置: %+v", r)
	}
	var assigned bool
	if err := a.pool.QueryRow(t.Context(), "SELECT room_hash=$1 FROM item WHERE household_id=$2 AND id=$3", hash, a.home, lamp).Scan(&assigned); err != nil || !assigned {
		t.Fatal("撤销未恢复家具归属", err)
	}
	a.call(t, "POST", "/api/plan/history", `{"action":"redo"}`, 204)
	expectRemoved(t, &a, hash)
	livingPlan(t, &a, "")
}

func TestRoomRemovalPreservesSharedAndUnrelatedWalls(t *testing.T) {
	a := agentSetup(t, "latest")
	p := livingPlan(t, &a, `,{"ax":500,"ay":0,"bx":800,"by":0},{"ax":800,"ay":0,"bx":800,"by":400},{"ax":800,"ay":400,"bx":500,"by":400},{"ax":950,"ay":100,"bx":950,"by":200}`)
	if len(p.Rooms) != 2 {
		t.Fatalf("rooms=%d", len(p.Rooms))
	}
	hash := p.Rooms[0].Hash
	a.call(t, "PATCH", "/api/rooms/"+p.Rooms[1].Hash, `{"name":"书房","kind":"study"}`, 200)
	walls := p.Rooms[0].RemovableWallIDs
	if len(walls) != 3 {
		t.Fatalf("只应允许删除三面独立墙，实际 %v", walls)
	}
	n := 0
	for _, w := range p.Walls {
		if w.AX >= 500 && w.BX >= 500 {
			continue
		}
		if !slices.Contains(walls, w.ID) {
			t.Fatal("独立墙未出现在可删除列表中")
		}
		a.call(t, "DELETE", "/api/walls/"+w.ID, "", 204)
		n++
		if n < 3 && len(roomPlan(t, &a).StaleRooms) != 1 {
			t.Fatal("尚在调整的房间被误清理")
		}
	}
	q := expectRemoved(t, &a, hash)
	if n != 3 || len(q.Rooms) != 1 || q.Rooms[0].Name == nil || *q.Rooms[0].Name != "书房" || q.OpenWalls != 1 {
		t.Fatalf("邻室或其他墙被误删: %+v", q)
	}
}

func TestRoomRemovalReplaceAndLegacyImport(t *testing.T) {
	a := agentSetup(t, "latest")
	p := livingPlan(t, &a, "")
	hash := p.Rooms[0].Hash
	a.call(t, "PUT", "/api/plan", fmt.Sprintf(`{"version":%d,"walls":[]}`, p.Version), 200)
	q := expectRemoved(t, &a, hash)
	a.fixture(t, `INSERT INTO room_name(household_id,polygon_hash,name,kind) VALUES($1,$2,'过时客厅','living')`, a.home, hash)
	if len(roomPlan(t, &a).StaleRooms) != 0 {
		t.Fatal("旧版本无墙时残留名称遮挡重新绘制")
	}
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"trace":true,"import":true}`, 200)
	body := fmt.Sprintf(`{"version":%d,"automatic":true,"walls":[],"room":%s}`, q.Version, testRoom)
	preview := a.call(t, "POST", "/api/agent/plan/preview", body, 200)
	var first struct{ Draft json.RawMessage }
	if err := json.Unmarshal([]byte(preview), &first); err != nil || len(first.Draft) == 0 {
		t.Fatalf("missing draft: %v", err)
	}
	preview = a.call(t, "POST", "/api/agent/plan/preview", string(first.Draft), 200)
	a.call(t, "POST", "/api/agent/plan", `{"token":"`+dotToken(t, preview)+`",`+string(first.Draft[1:]), 200)
	p = roomPlan(t, &a)
	if len(p.Rooms) != 1 || p.Rooms[0].Name == nil || *p.Rooms[0].Name != "客厅" || len(p.StaleRooms) != 0 {
		t.Fatalf("清空后不能重新绘制: %+v", p.Rooms)
	}
}
