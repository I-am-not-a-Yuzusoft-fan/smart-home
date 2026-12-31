package api_test

import (
	"encoding/json"
	"strings"
	"testing"
)

const testRoom = `{"name":"客厅","kind":"living","widthCm":500,"depthCm":400,"furniture":[{"typeKey":"desk_lamp","name":"小灯","on":"茶几"},{"typeKey":"table","name":"茶几","x":210,"y":180}]}`

func TestAgentRoomCommand(t *testing.T) {
	a := agentSetup(t, "latest")
	a.withModel(t, func(body string) string {
		if !strings.Contains(body, "widthCm") || !strings.Contains(body, "layout") {
			t.Error("missing creation tool")
		}
		return `{"tool":"layout","room":` + testRoom + `}`
	})
	const prev = "/api/agent/plan/preview"
	const body = `{"version":1,"automatic":true,"walls":[],"room":` + testRoom + `}`
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"trace":true}`, 200)
	a.call(t, "POST", prev, body, 403)
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"trace":true,"import":true}`, 200)
	for _, bad := range []string{
		strings.Replace(body, `"widthCm":500`, `"widthCm":0`, 1),
		strings.Replace(body, `"widthCm":500`, `"widthCm":5001`, 1),
		strings.Replace(body, "desk_lamp", "mijia_desk_lamp", 1),
		strings.Replace(body, `"on":"茶几"`, `"on":"不存在"`, 1),
		strings.Replace(body, "table", "sofa", 1),
		strings.Replace(body, `"x":210`, `"x":1000`, 1),
		strings.Replace(body, `"kind":"living"`, `"kind":"admin"`, 1),
		strings.Replace(body, `"name":"小灯"`, `"name":"茶几"`, 1),
	} {
		a.call(t, "POST", prev, bad, 400)
	}
	area := a.call(t, "POST", prev, `{"version":1,"automatic":true,"walls":[],"room":{"name":"书房","areaM2":20}}`, 200)
	if !strings.Contains(area, `"kind":"study"`) || !strings.Contains(area, `"area":20`) {
		t.Fatal(area)
	}
	local := a.call(t, "POST", prev, body, 200)
	input := `{"mode":"agent","prompt":"画个客厅，茶几上放灯","consent":true,"provider":"openai","model":"gpt-4.1","personal":false,"draft":{"version":1,"automatic":true,"walls":[]}}`
	model := a.call(t, "POST", infer, input, 200)
	var draft string
	for _, answer := range []string{local, model} {
		var got struct {
			Draft json.RawMessage `json:"draft"`
		}
		if err := json.Unmarshal([]byte(answer), &got); err != nil {
			t.Fatal(err)
		}
		var plan struct {
			Walls []json.RawMessage
			Rooms []struct{ Name, Kind string }
			Items []struct {
				X, Y float64
				Room string `json:"roomName"`
			}
		}
		if json.Unmarshal(got.Draft, &plan) != nil || len(plan.Rooms) != 1 || plan.Rooms[0].Name != "客厅" || plan.Rooms[0].Kind != "living" || len(plan.Walls) != 4 || len(plan.Items) != 2 {
			t.Fatal(answer)
		}
		for _, item := range plan.Items {
			if item.X != 210 || item.Y != 180 || item.Room != "客厅" {
				t.Fatal(item)
			}
		}
		if draft != "" && draft != string(got.Draft) {
			t.Fatal("model and local geometry differ")
		}
		draft = string(got.Draft)
	}
	if strings.Contains(a.call(t, "GET", "/api/plan", "", 200), `"thickness":12`) {
		t.Fatal("preview wrote real walls")
	}
	res := a.call(t, "POST", prev, draft, 200)
	if !strings.Contains(res, `"area":20`) || !strings.Contains(res, `"roomAssignedCount":2`) || strings.Contains(res, "可能重叠") {
		t.Fatal(res)
	}
	apply := `{"token":"` + dotToken(t, res) + `",` + draft[1:]
	a.call(t, "POST", "/api/agent/plan", strings.Replace(apply, "小灯", "别的灯", 1), 409)
	a.call(t, "POST", "/api/agent/plan", apply, 200)
	a.call(t, "POST", "/api/agent/plan", apply, 409)
	a.call(t, "GET", "/api/plan", "", 200)
	used := strings.Replace(body, `"version":1`, `"version":2`, 1)
	a.call(t, "POST", prev, used, 409)
	standalone := strings.Replace(used, `"version":2`, `"version":2,"previewOnly":true`, 1)
	result := a.call(t, "POST", prev, standalone, 200)
	if !strings.Contains(result, `"token":""`) {
		t.Fatal("standalone drawing got a ticket")
	}
	a.call(t, "POST", "/api/agent/plan", strings.Replace(apply, `"version":1`, `"version":2,"previewOnly":true`, 1), 403)

	var saved []struct {
		ID, Name string
		X        float64
	}
	check := func(want float64) string {
		if err := json.Unmarshal([]byte(a.call(t, "GET", "/api/items", "", 200)), &saved); err != nil || len(saved) != 2 {
			t.Fatalf("items %v %v", saved, err)
		}
		id := ""
		for _, m := range saved {
			if m.X != want {
				t.Fatalf("wrong position %v", m)
			}
			if m.Name == "茶几" {
				id = m.ID
			}
		}
		return id
	}
	id := check(210)
	move := `{"version":2,"move":{"itemId":"` + id + `","dx":30,"dy":0}}`
	a.call(t, "POST", prev, move, 403)
	a.call(t, "PUT", "/api/agent/tools", `{"enabled":true,"trace":true,"inventory":true,"import":true}`, 200)
	a.call(t, "POST", prev, strings.Replace(move, id, "11111111-2222-3333-4444-555555555555", 1), 404)
	a.call(t, "POST", prev, strings.Replace(move, `"dx":30`, `"dx":-800`, 1), 400)
	ghost := a.call(t, "POST", prev, move, 200)
	if strings.Count(ghost, `"x":240`) != 2 {
		t.Fatal(ghost)
	}
	check(210)
	execute := `{"token":"` + dotToken(t, ghost) + `",` + move[1:]
	a.call(t, "POST", "/api/agent/plan", strings.Replace(execute, `"dx":30`, `"dx":31`, 1), 409)
	check(210)
	a.call(t, "POST", "/api/agent/plan", execute, 200)
	check(240)
	a.call(t, "POST", "/api/agent/plan", execute, 409)
	check(240)
}
