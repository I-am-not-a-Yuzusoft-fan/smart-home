package api_test

import (
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"testing"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control/controltest"
)

// Exercise the public export fields end to end with a household-scoped custom
// template. Live readings, bindings and credentials are intentionally not
// portable layout data.
func TestHouseholdItemRoundTripAndRetry(t *testing.T) {
	controltest.Scope(t)
	h := newTestServer(t)
	admin, member := loginAs(t, h, "zhang"), loginAs(t, h, "li")
	const key = "roundtrip_rack"
	const name = "测试架,一号"
	if r := do(t, h, "POST", "/api/item-types", validItemTypeBody(key), admin); r.Code != 201 {
		t.Fatal("custom type creation", r.Code)
	}
	if r := do(t, h, "POST", "/api/item-types", validItemTypeBody(key), admin); r.Code != 409 {
		t.Fatal("duplicate type was accepted")
	}
	initial := createItem(t, h, admin, fmt.Sprintf(`{"name":%q,"typeKey":%q,"roomHash":%q,"x":123.5,"y":455.25,"rotation":37.5}`, name, key, seedRoomHash))
	query := "?room=" + seedRoomHash + "&kind=device&q=" + url.QueryEscape(name)
	check := func() itemResponse {
		t.Helper()
		matches := listItems(t, h, admin, query)
		if len(matches) != 1 {
			t.Fatalf("expected a unique filtered item, got %d", len(matches))
		}
		it := matches[0]
		if it.TypeKey != key || it.Name != name || it.RoomHash == nil || *it.RoomHash != seedRoomHash || it.RoomName == nil || initial.RoomName == nil || *it.RoomName != *initial.RoomName || it.X != initial.X || it.Y != initial.Y || it.Rotation != initial.Rotation {
			t.Fatal("layout fields changed during round trip")
		}
		return it
	}
	current := check()
	if r := do(t, h, "DELETE", "/api/item-types/"+key, "", admin); r.Code != 409 {
		t.Fatal("a type currently in use was deleted")
	}
	if r := do(t, h, "PATCH", "/api/items/"+current.ID, `{"x":5001,"y":1}`, admin); r.Code != 400 {
		t.Fatalf("invalid coordinate returned %d", r.Code)
	}
	if r := do(t, h, "GET", "/api/items?kind=unsupported", "", admin); r.Code != 400 {
		t.Fatal("invalid filter accepted")
	}
	if r := do(t, h, "GET", "/api/items/export?format=xml", "", admin); r.Code != 400 {
		t.Fatal("invalid export accepted")
	}
	if r := do(t, h, "POST", "/api/items/import", `{"format":"json","mode":"replace","content":"[]"}`, admin); r.Code != 400 {
		t.Fatal("invalid import strategy accepted")
	}
	if r := do(t, h, "GET", "/api/items/export", "", member); r.Code != 403 {
		t.Fatal("non-admin exported the household")
	}
	if r := do(t, h, "POST", "/api/items/import", `{"format":"json","mode":"overwrite","content":"[]"}`, member); r.Code != 403 {
		t.Fatal("non-admin imported data")
	}
	check()
	type report struct {
		Created, Updated, Skipped int
		Errors                    []struct {
			Row     int
			Message string
		}
	}
	load := func(format, mode, content string) report {
		t.Helper()
		body, _ := json.Marshal(map[string]string{"format": format, "mode": mode, "content": content})
		w := do(t, h, "POST", "/api/items/import", string(body), admin)
		var out report
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &out) != nil {
			t.Fatalf("could not import %s, status=%d", format, w.Code)
		}
		return out
	}
	for _, format := range []string{"json", "csv"} {
		file := do(t, h, "GET", "/api/items/export?format="+format, "", admin)
		if file.Code != 200 || !strings.Contains(file.Body.String(), key) || strings.Contains(file.Body.String(), "binding") {
			t.Fatalf("invalid %s export", format)
		}
		if format == "csv" && !strings.HasPrefix(file.Body.String(), "\uFEFFname,typeKey,roomName,x,y,rotation") {
			t.Fatal("CSV header missing")
		}
		if r := do(t, h, "DELETE", "/api/items/"+current.ID, "", admin); r.Code != 204 {
			t.Fatal("could not remove the fixture")
		}
		first := load(format, "skip", file.Body.String())
		if first.Created != 1 || first.Updated != 0 || len(first.Errors) != 0 {
			t.Fatalf("first %s import: %+v", format, first)
		}
		current = check()
		retry := load(format, "skip", file.Body.String())
		if retry.Created != 0 || retry.Updated != 0 || retry.Skipped != first.Skipped+1 || len(retry.Errors) != 0 || check().ID != current.ID {
			t.Fatalf("retry duplicated %s import: %+v", format, retry)
		}
	}
	mixed := load("csv", "skip", "name,typeKey,x,y,rotation\n有效的测试架,"+key+",0,5000,0\n无效坐标,"+key+",-1,1,0\n无效数值,"+key+",NaN,1,0\n缺失模板,absent_type,12,12,0\n")
	if mixed.Created != 1 || len(mixed.Errors) != 3 {
		t.Fatalf("invalid row isolation: %+v", mixed)
	}
	for i, row := range mixed.Errors {
		if row.Row != i+3 || row.Message == "" {
			t.Fatalf("incorrect row report: %+v", row)
		}
	}
	if got := listItems(t, h, admin, "?q="+url.QueryEscape("有效的测试架")); len(got) != 1 || got[0].X != 0 || got[0].Y != 5000 {
		t.Fatal("boundary coordinates lost")
	}
	for _, x := range []int{100, 200} {
		createItem(t, h, admin, fmt.Sprintf(`{"typeKey":"sofa","name":"同名物品","x":%d,"y":10}`, x))
	}
	ambiguous := load("json", "overwrite", `[{"typeKey":"sofa","name":"同名物品","x":333,"y":1},
		{"typeKey":"sofa","name":"旧房间","roomHash":"00ffdd22334455aa","x":100,"y":100}]`)
	if ambiguous.Created != 0 || ambiguous.Updated != 0 || len(ambiguous.Errors) != 2 {
		t.Fatalf("an ambiguous item or unknown room was silently selected: %+v", ambiguous)
	}
	for _, match := range listItems(t, h, admin, "?q="+url.QueryEscape("同名物品")) {
		if match.X == 333 {
			t.Fatal("ambiguous import changed the wrong item")
		}
	}
	check()
}
