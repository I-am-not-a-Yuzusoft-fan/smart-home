package api_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"
)

func TestPageHistory(t *testing.T) {
	h := newTestServer(t)
	cookie := sessionCookie(t, do(t, h, "POST", "/api/auth/login", `{"username":"zhang","password":"demo1234"}`, nil))
	page := uuid.NewString()
	call := planCaller(t, h, cookie, &page)
	action := func(name string, status int) {
		t.Helper()
		call(http.MethodPost, "/api/plan/history", `{"action":"`+name+`"}`, status)
	}
	get := func() planBody { return decodePlan(t, call("GET", "/api/plan", "", 200).Body.Bytes()) }
	initial := get()
	item := call("POST", "/api/items", `{"typeKey":"sofa","x":1600,"y":1600,"rotation":0,"name":"历史测试沙发"}`, 201)
	var placed struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(item.Body.Bytes(), &placed); err != nil || placed.ID == "" {
		t.Fatal("missing item id")
	}
	path := "/api/items/" + placed.ID
	for i := 1; i <= 21; i++ {
		rec := call("PATCH", path, fmt.Sprintf(`{"x":%d}`, 1600+i), 200)
		if i == 21 && !strings.Contains(rec.Header().Get("X-Plan-History"), `"undo":20`) {
			t.Fatal(rec.Header())
		}
	}
	call("POST", "/api/walls", `{"ax":-1}`, 400)
	for range 20 {
		action("undo", 204)
	}
	action("undo", 409)
	if !strings.Contains(call("GET", "/api/items", "", 200).Body.String(), placed.ID) {
		t.Fatal("20 steps must not erase initial placement")
	}
	action("redo", 204)
	call("DELETE", path, "", 204)
	action("redo", 409)
	action("undo", 204)
	if !strings.Contains(call("GET", "/api/items", "", 200).Body.String(), placed.ID) {
		t.Fatal("undo did not restore original id")
	}
	action("reset", 204)
	if strings.Contains(call("GET", "/api/items", "", 200).Body.String(), placed.ID) {
		t.Fatal("initial snapshot lost")
	}
	action("undo", 204)
	action("redo", 204)
	// 删除墙的级联影响也必须在同一步恢复，关联 ID 不能更换。
	call("POST", "/api/walls", `{"ax":3000,"ay":3500,"bx":3600,"by":3500}`, 201)
	var wallID string
	for _, wall := range get().Walls {
		if wall.AY == 3500 && wall.BY == 3500 {
			wallID = wall.ID
		}
	}
	call("POST", "/api/openings", fmt.Sprintf(`{"wallId":%q,"kind":"window","offset":100,"width":90}`, wallID), 201)
	openingID := openingsOnWall(get().Openings, wallID)[0].ID
	curtain := call("POST", "/api/items", fmt.Sprintf(`{"typeKey":"curtain","name":"窗帘","x":0,"y":0,"wallId":%q,"wallOffset":120}`, wallID), 201)
	if err := json.Unmarshal(curtain.Body.Bytes(), &placed); err != nil {
		t.Fatal(err)
	}
	call("DELETE", "/api/walls/"+wallID, "", 204)
	action("undo", 204)
	if got := openingsOnWall(get().Openings, wallID); len(got) != 1 || got[0].ID != openingID || !strings.Contains(call("GET", "/api/items", "", 200).Body.String(), placed.ID) {
		t.Fatal("lost mounted item or opening")
	}
	img := pngBytes(t, 64, 32)
	call("PUT", "/api/plan/underlay", string(img), 200)
	call("DELETE", "/api/plan/underlay", "", 204)
	action("undo", 204)
	if !bytes.Equal(img, call("GET", "/api/plan/underlay/image", "", 200).Body.Bytes()) {
		t.Fatal("underlay bytes were lost")
	}
	action("reset", 204)
	first := page
	second := uuid.NewString()
	page = second
	get()
	call("POST", "/api/walls", `{"ax":3200,"ay":3800,"bx":3600,"by":3800,"arcExtent":70}`, 201)
	page = first
	action("undo", 409)
	if len(get().Walls) != len(initial.Walls)+1 {
		t.Fatal("concurrent edit overwritten")
	}
	page = second
	action("reset", 204)
}

func planCaller(t *testing.T, h http.Handler, cookie *http.Cookie, page *string) func(string, string, string, int) *httptest.ResponseRecorder {
	t.Helper()
	return func(method, path, body string, status int) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.AddCookie(cookie)
		r.Header.Set("X-Plan-Page", *page)
		r.Header.Set("X-Requested-With", "fetch")
		r.Header.Set("Content-Type", "application/json")
		if method == "PUT" && path == "/api/plan/underlay" {
			r.Header.Set("Content-Type", "application/octet-stream")
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, r)
		if rec.Code != status {
			t.Fatalf("%s %s: %d %s", method, path, rec.Code, rec.Body)
		}
		return rec
	}
}

func TestHistoryDeletedTemplate(t *testing.T) {
	h := newTestServer(t)
	admin := loginAs(t, h, "zhang")
	page := uuid.NewString()
	call := planCaller(t, h, admin, &page)
	key := "history_rack"
	path := "/api/item-types/" + key
	call("POST", "/api/item-types", validItemTypeBody(key), 201)
	t.Cleanup(func() { do(t, h, "DELETE", path, "", admin) })
	item := createItem(t, h, admin, `{"typeKey":"history_rack","name":"测试晾衣架","x":1900,"y":1500}`)
	t.Cleanup(func() { do(t, h, "DELETE", "/api/items/"+item.ID, "", admin) })
	call("GET", "/api/plan", "", 200)
	call("DELETE", "/api/items/"+item.ID, "", 204)
	other := uuid.NewString()
	otherPage := planCaller(t, h, admin, &other)
	otherPage("GET", "/api/plan", "", 200)
	if r := call("DELETE", path, "", 204); r.Header().Get("X-Plan-History") != "stale" {
		t.Fatal("未清除引用已删除模板的历史")
	}
	for _, action := range []string{"undo", "reset"} {
		if r := call("POST", "/api/plan/history", `{"action":"`+action+`"}`, 409); r.Header().Get("X-Plan-History") != "stale" {
			t.Fatal("历史失效应明确要求刷新")
		}
	}
	otherPage("POST", "/api/plan/history", `{"action":"reset"}`, 204)
}

func TestHistoryKeepsLatestDevice(t *testing.T) {
	h := newTestServer(t)
	admin := loginAs(t, h, "zhang")
	page := uuid.NewString()
	call := planCaller(t, h, admin, &page)
	light := createItem(t, h, admin, `{"typeKey":"ceiling_light","name":"历史灯","x":1900,"y":1600,"attrs":{"binding":{"deviceId":"old"}}}`)
	path := "/api/items/" + light.ID
	t.Cleanup(func() { do(t, h, "DELETE", path, "", admin) })
	call("GET", "/api/plan", "", 200)
	call("PATCH", path, `{"x":1950}`, 200)
	call("POST", path+"/commands", `{"capabilityKey":"on","value":true,"requestId":"`+uuid.NewString()+`"}`, 202)
	// 扫码与控制接口不带页面头，也不应阻止后续的同页布局编辑。
	if rec := do(t, h, "PATCH", path, `{"attrs":{"binding":{"deviceId":"new"}}}`, admin); rec.Code != 200 {
		t.Fatalf("binding: %s", rec.Body)
	}
	call("PATCH", path, `{"x":2000}`, 200)
	pool := testPool(t)
	check := func() {
		t.Helper()
		for _, it := range listItems(t, h, admin, "") {
			if it.ID != light.ID {
				continue
			}
			binding, _ := it.Attrs["binding"].(map[string]any)
			if it.X != 1900 || binding["deviceId"] != "new" {
				t.Fatalf("布局或最新绑定丢失: %+v", it)
			}
			var on bool
			if err := pool.QueryRow(t.Context(), `SELECT value FROM capability_state WHERE item_id=$1 AND capability_key='on'`, light.ID).Scan(&on); err != nil || !on {
				t.Fatalf("开灯状态丢失: %v %v", on, err)
			}
			return
		}
		t.Fatal("设备未恢复")
	}
	call("POST", "/api/plan/history", `{"action":"reset"}`, 204)
	check()
	call("DELETE", path, "", 204)
	call("POST", "/api/plan/history", `{"action":"reset"}`, 204)
	check()
	call("POST", "/api/plan/history", `{"action":"undo"}`, 204)
	call("POST", "/api/plan/history", `{"action":"redo"}`, 204)
	check()
}

func TestSelectionRoomAssignment(t *testing.T) {
	h := newTestServer(t)
	admin := loginAs(t, h, "zhang")
	page := uuid.NewString()
	call := planCaller(t, h, admin, &page)
	item := createItem(t, h, admin, `{"typeKey":"ceiling_light","name":"房间灯","x":1900,"y":1600,"roomHash":"`+seedRoomHash+`"}`)
	t.Cleanup(func() { do(t, h, "DELETE", "/api/items/"+item.ID, "", admin) })
	transform := func(action string, x, y int) *string {
		t.Helper()
		version := decodePlan(t, call("GET", "/api/plan", "", 200).Body.Bytes()).Version
		call("POST", "/api/plan/selection", fmt.Sprintf(`{"version":%d,"action":%q,"degrees":90,"x":%d,"y":%d,"wallIds":[],"itemIds":[%q]}`, version, action, x, y, item.ID), 200)
		for _, it := range listItems(t, h, admin, "") {
			if it.ID == item.ID {
				return it.RoomHash
			}
		}
		t.Fatal("物品丢失")
		return nil
	}
	if room := transform("rotate", 1900, 1600); room == nil || *room != seedRoomHash {
		t.Fatal("原地旋转覆盖了手工分配的房间")
	}
	if room := transform("move", 500, 100); room != nil {
		t.Fatal("移入未命名区域仍保留旧房间")
	}
}
