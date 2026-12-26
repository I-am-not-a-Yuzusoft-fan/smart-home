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
	call := func(method, path, body string, status int) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.AddCookie(cookie)
		r.Header.Set("X-Plan-Page", page)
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
