package api_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api"
)

// The fake QR source and the simulator use no external service. Exercise the
// real HTTP handlers, tenant-scoped storage, selection transaction and import.
func TestMijiaMaterialLifecycleAndIsolation(t *testing.T) {
	f := newPlacementFixture(t)
	f.server.ConfigureDeployment(api.DeploymentOptions{Demo: true, Channel: "latest", AllowCloudDevices: true})
	call := func(cookie *http.Cookie, method, path, body string, want int) string {
		t.Helper()
		w := do(t, f.srv, method, path, body, cookie)
		if w.Code != want {
			t.Fatalf("%s %s returned %d, want %d: %s", method, path, w.Code, want, w.Body)
		}
		return w.Body.String()
	}
	version := func() int64 {
		t.Helper()
		return int64(decodePlan(t, []byte(call(f.cookie, "GET", "/api/plan", "", 200))).Version)
	}
	for _, key := range []string{"mijia", "mijia_desk_lamp", "mijia_sensor_th"} {
		body := fmt.Sprintf(`{"name":"直接放置","typeKey":%q,"x":180,"y":200}`, key)
		if !strings.Contains(call(f.cookie, "POST", "/api/items", body, 400), "扫码") {
			t.Fatalf("no scan guidance for %s", key)
		}
	}
	sim := createItem(t, f.srv, f.cookie, `{"name":"普通台灯","typeKey":"desk_lamp","x":275,"y":255}`)
	createItem(t, f.srv, f.cookie, `{"name":"HomeKit 台灯","typeKey":"homekit_desk_lamp","x":290,"y":70}`)
	f.assertCount(t, 0)
	scanned := f.post(t, placementBody(f.session(t), "104", 125, 145, ""), 201)
	lamp := scanned.Item.Id.String()
	if scanned.Item.TypeKey != "mijia_desk_lamp" || len(listItems(t, f.srv, f.cookie, "")) != 3 {
		t.Fatal("placement created a placeholder or used the wrong profile")
	}

	selection := func(action string, ids, walls []string, dx, dy int) string {
		t.Helper()
		body, err := json.Marshal(map[string]any{"action": action, "version": version(), "itemIds": ids, "wallIds": walls, "x": dx, "y": dy})
		if err != nil {
			t.Fatal(err)
		}
		return string(body)
	}
	const path = "/api/plan/selection"
	before := version()
	mixed := selection("copy", []string{sim.ID, lamp}, []string{}, 20, 25)
	if !strings.Contains(call(f.cookie, "POST", path, mixed, 400), "扫码") || version() != before || len(listItems(t, f.srv, f.cookie, "")) != 3 {
		t.Fatal("copy committed a partial selection")
	}
	call(f.cookie, "POST", path, selection("copy", []string{sim.ID}, []string{}, 45, 30), 200)
	call(f.cookie, "POST", path, selection("move", []string{lamp}, []string{}, 30, 20), 200)
	check := func(x, y float64, ip string) {
		t.Helper()
		f.assertCount(t, 1)
		for _, it := range listItems(t, f.srv, f.cookie, "") {
			if it.ID != lamp {
				continue
			}
			b, _ := it.Attrs["binding"].(map[string]any)
			if it.X != x || it.Y != y || it.TypeKey != "mijia_desk_lamp" || b["deviceId"] != "104" || b["ip"] != ip || b["householdId"] != f.home.String() {
				t.Fatal("wrong coordinates or changed device identity")
			}
			return
		}
		t.Fatal("lost the original lamp")
	}
	check(155, 165, "192.168.1.5")
	rebind := fmt.Sprintf(`{"sessionId":%q,"deviceId":"104","ip":"192.168.1.44"}`, f.session(t))
	call(f.cookie, "POST", "/api/items/"+lamp+"/mijia/bind", rebind, 200)
	check(155, 165, "192.168.1.44")

	body, _ := json.Marshal(map[string]string{"format": "csv", "mode": "overwrite", "content": "name,typeKey,x,y\n扫码设备,mijia_desk_lamp,205,215\n新灯,mijia_desk_lamp,75,210\n普通传感器,sensor_th,65,95\n"})
	imported := call(f.cookie, "POST", "/api/items/import", string(body), 200)
	var report struct {
		Created, Updated int
		Errors           []struct{ Message string }
	}
	if json.Unmarshal([]byte(imported), &report) != nil || report.Created != 1 || report.Updated != 1 || len(report.Errors) != 1 || !strings.Contains(report.Errors[0].Message, "扫码") {
		t.Fatalf("unexpected mixed import report: %s", imported)
	}
	check(205, 215, "192.168.1.44")
	member := f.agentClient
	member.user = uuid.New()
	member.login(t, "member")
	view := call(member.cookie, "GET", "/api/items", "", 200)
	if !strings.Contains(view, `"bound":true`) || strings.Contains(view, "192.168.") || strings.Contains(view, `"binding"`) {
		t.Fatal("incorrect member view of physical devices")
	}

	other := f.agentClient
	other.home, other.user = uuid.New(), uuid.New()
	f.fixture(t, `INSERT INTO household(id,name,invite_token) VALUES ($1,'其他家庭',$2)`, other.home, uuid.NewString())
	other.login(t, "admin")
	call(other.cookie, "POST", path, selection("copy", []string{lamp}, []string{}, 10, 30), 409)
	call(other.cookie, "PATCH", "/api/items/"+lamp, `{"x":20,"y":40}`, 404)
	if len(listItems(t, f.srv, other.cookie, "")) != 0 {
		t.Fatal("copied device into another household")
	}
	check(205, 215, "192.168.1.44")
	wall := fmt.Sprintf(`,"wallId":%q,"wallOffset":125`, f.wall)
	f.post(t, placementBody(f.session(t), "102", 0, 0, wall), 201)
	before = version()
	if !strings.Contains(call(f.cookie, "POST", path, selection("copy", []string{}, []string{f.wall}, 0, 600), 400), "扫码") || version() != before {
		t.Fatal("copying a wall bypassed the sensor identity check")
	}
	f.assertCount(t, 2)
	if strings.Contains(call(other.cookie, "GET", "/api/item-types", "", 200), "mijia_sensor_pir") {
		t.Fatal("another household received the scanned sensor type")
	}
}
