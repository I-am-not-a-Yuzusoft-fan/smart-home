package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

func materialServer(t *testing.T) (*Server, *stubItemStore) {
	t.Helper()
	s, _, _, _ := newUnitServer()
	s.ConfigureDeployment(DeploymentOptions{Demo: true, Channel: "latest"})
	catalog := s.itemTypes.(*stubTypeStore).types
	for _, key := range []string{"desk_lamp", "sensor_th", "homekit_desk_lamp", "mijia_desk_lamp", "mijia_sensor_th", "another_model"} {
		driver := "simulator"
		switch key {
		case "another_model", "mijia_desk_lamp":
			driver = "mijia-lan"
		case "homekit_desk_lamp":
			driver = "homekit-lan"
		}
		typ := ItemType{Key: key, Name: key, Kind: "device", Mount: "floor", Driver: &driver, DefaultWidth: 24, DefaultDepth: 24}
		if key == "mijia_sensor_th" {
			typ.Driver = nil
		}
		catalog[key] = typ
	}
	return s, s.items.(*stubItemStore)
}

func materialRequest(method, body string) *http.Request {
	ctx := context.WithValue(context.Background(), accountKey{}, Account{Role: "admin", ID: uuid.New()})
	return httptest.NewRequest(method, "/api/items", strings.NewReader(body)).WithContext(ctx)
}

func TestMaterialCreateNoDB(t *testing.T) {
	for _, options := range []DeploymentOptions{{Demo: true, Channel: "latest"}, {Channel: "latest"}, {Channel: "stable"}} {
		s, items := materialServer(t)
		s.ConfigureDeployment(options)
		before := len(items.items)
		for _, key := range []string{"mijia", "mijia_desk_lamp", "mijia_sensor_th", "mijia_door_sensor", "home:test:mijia_sensor_pir", "another_model"} {
			for _, attrs := range []string{"{}", `{"binding":{"deviceId":"123","model":"untrusted","mode":"identity"}}`} {
				w := httptest.NewRecorder()
				s.CreateItem(w, materialRequest(http.MethodPost, `{"typeKey":"`+key+`","name":"真机","attrs":`+attrs+`}`))
				if w.Code != 400 || !strings.Contains(w.Body.String(), "扫码") || len(items.items) != before {
					t.Fatalf("accepted direct scan result %s (%+v): %d %s", key, options, w.Code, w.Body)
				}
			}
		}
		for _, key := range []string{"desk_lamp", "sensor_th", "homekit_desk_lamp"} {
			w := httptest.NewRecorder()
			s.CreateItem(w, materialRequest(http.MethodPost, `{"typeKey":"`+key+`","name":"普通物品","x":20,"y":20}`))
			if w.Code != 201 {
				t.Fatalf("blocked %s: %d %s", key, w.Code, w.Body)
			}
		}
	}
}

func TestMaterialTypeAndInstanceNoDB(t *testing.T) {
	s, items := materialServer(t)
	old := store.Item{ID: uuid.New(), Kind: "device", TypeKey: "mijia_desk_lamp", Name: "旧台灯", Attrs: json.RawMessage(`{"binding":{"deviceId":"existing"}}`)}
	items.items = append(items.items, old)
	w := httptest.NewRecorder()
	s.ListItemTypes(w, materialRequest(http.MethodGet, ""))
	if w.Code != 200 || !strings.Contains(w.Body.String(), "mijia_desk_lamp") || !strings.Contains(w.Body.String(), "mijia_sensor_th") {
		t.Fatalf("missing rendering metadata: %s", w.Body)
	}
	w = httptest.NewRecorder()
	s.UpdateItem(w, materialRequest(http.MethodPatch, `{"name":"阅读灯","x":230,"y":175}`), old.ID)
	moved := items.items[len(items.items)-1]
	if w.Code != 200 || moved.X != 230 || moved.Name != "阅读灯" || moved.ID != old.ID || string(moved.Attrs) != string(old.Attrs) {
		t.Fatalf("failed to move an existing lamp: %d %s", w.Code, w.Body)
	}
	for _, key := range []string{"mijia", "mijia_desk_lamp", "mijia_sensor_lux"} {
		w = httptest.NewRecorder()
		s.CreateItemType(w, materialRequest(http.MethodPost, `{"key":"`+key+`","kind":"device","name":"仿真","driver":"simulator","capabilities":[]}`))
		if w.Code != 400 || !strings.Contains(w.Body.String(), "扫码") {
			t.Fatalf("accepted result type: %s", w.Body)
		}
	}
	for _, key := range []string{"mijia_desk_lamp", "mijia_sensor_lux", "another_model"} {
		w = httptest.NewRecorder()
		s.UpdateItemType(w, materialRequest(http.MethodPatch, `{"driver":"simulator"}`), key)
		if w.Code != 409 {
			t.Errorf("allowed changing the driver on %q: %d %s", key, w.Code, w.Body)
		}
		w = httptest.NewRecorder()
		s.DeleteItemType(w, materialRequest(http.MethodDelete, ""), key)
		if w.Code != 409 {
			t.Errorf("allowed deleting a reserved type %q: %d %s", key, w.Code, w.Body)
		}
	}
}

func TestMaterialBindingNoDB(t *testing.T) {
	s, items := materialServer(t)
	for _, attrs := range []string{`{"bound":true}`, `{"binding":{"mode":"identity","deviceId":"untrusted"}}`} {
		w := httptest.NewRecorder()
		s.CreateItem(w, materialRequest(http.MethodPost, `{"typeKey":"desk_lamp","name":"普通台灯","attrs":`+attrs+`}`))
		if w.Code != 400 || len(items.items) != 1 {
			t.Fatalf("forged new binding: %d %s", w.Code, w.Body)
		}
		w = httptest.NewRecorder()
		s.UpdateItem(w, materialRequest(http.MethodPatch, `{"attrs":`+attrs+`}`), items.items[0].ID)
		if w.Code != 400 {
			t.Fatalf("forged existing binding: %d %s", w.Code, w.Body)
		}
	}
	for _, key := range []string{"homekit_desk_lamp", "mijia_desk_lamp"} {
		id := uuid.New()
		items.items = append(items.items, store.Item{ID: id, Kind: "device", TypeKey: key, Name: "旧灯", Attrs: json.RawMessage(`{}`)})
		w := httptest.NewRecorder()
		s.UpdateItem(w, materialRequest(http.MethodPatch, `{"attrs":{"binding":{"ip":"192.168.1.10","model":"test","deviceId":"existing"}}}`), id)
		if w.Code != 200 {
			t.Errorf("lost manual demo setup for %q: %d %s", key, w.Code, w.Body)
		}
	}
}

func TestMaterialImportNoDB(t *testing.T) {
	for _, input := range []importRequest{
		{Format: "json", Mode: "overwrite", Content: `[{"name":"旧灯","typeKey":"mijia_desk_lamp","x":210,"y":225,"attrs":{"binding":{"deviceId":"different"}}},{"name":"新灯","typeKey":"mijia_desk_lamp"},{"name":"新传感器","typeKey":"mijia_sensor_lux"},{"name":"未知真机","typeKey":"another_model"},{"name":"模拟器","typeKey":"desk_lamp"}]`},
		{Format: "csv", Mode: "skip", Content: "name,typeKey,x,y\n旧灯,mijia_desk_lamp,210,225\n新灯,mijia_desk_lamp,20,30\n新传感器,mijia_sensor_lux,20,30\n未知真机,another_model,20,30\n模拟器,desk_lamp,20,30\n"},
	} {
		s, items := materialServer(t)
		old := store.Item{ID: uuid.New(), Kind: "device", Name: "旧灯", TypeKey: "mijia_desk_lamp", X: 100, Y: 100, Attrs: json.RawMessage(`{"binding":{"deviceId":"existing"}}`)}
		items.items = []store.Item{old}
		body, _ := json.Marshal(input)
		w := httptest.NewRecorder()
		s.ImportItems(w, materialRequest(http.MethodPost, string(body)))
		var report importReport
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &report) != nil || report.Created != 1 || len(report.Errors) != 3 || len(items.items) != 2 {
			t.Fatalf("wrong import: %d %s", w.Code, w.Body)
		}
		for _, e := range report.Errors {
			if !strings.Contains(e.Message, "扫码") {
				t.Errorf("unhelpful rejection: %v", e)
			}
		}
		moved := items.items[0]
		if moved.ID != old.ID || string(moved.Attrs) != string(old.Attrs) || items.items[1].TypeKey != "desk_lamp" ||
			input.Mode == "overwrite" && (report.Updated != 1 || moved.X != 210 || moved.Y != 225) ||
			input.Mode == "skip" && (report.Skipped != 1 || moved.X != old.X || moved.Y != old.Y) {
			t.Errorf("wrong legacy update: %v, %+v", items.items, report)
		}
	}
}

func TestMaterialLayoutNoDB(t *testing.T) {
	s, _ := materialServer(t)
	catalog := s.itemTypes.(*stubTypeStore).types
	for _, key := range []string{"mijia_desk_lamp", "mijia_sensor_th", "mijia_door_sensor", "another_model"} {
		_, _, err := resolveAgentItems([]agentDraftItem{{Name: "新设备", TypeKey: key}}, nil, nil, nil, nil, catalog)
		if err == nil || !strings.Contains(err.Error(), "扫码") {
			t.Errorf("renovation accepted %s: %v", key, err)
		}
	}
	a := agentRequest{ctx: context.Background(), tools: agentTools{Import: true}}
	_, err := a.prepareLayout(agentPlan{Automatic: true, Walls: []agentWall{
		{BX: 400, Thickness: 10}, {BY: 300, Thickness: 10},
		{AX: 400, BX: 400, BY: 300, Thickness: 10}, {AY: 300, BX: 400, BY: 300, Thickness: 10},
	}, Items: []draftObject{{Name: "新灯", Type: "mijia_desk_lamp"}}})
	if err == nil || !strings.Contains(err.Error(), "扫码") {
		t.Errorf("automatic layout accepted scan result: %v", err)
	}
}
