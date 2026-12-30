package control

import "testing"

func TestPointInPolygonAndPickRoom(t *testing.T) {
	living := Ring{
		Hash: "living_hash",
		Points: []Point{
			{X: 0, Y: 0}, {X: 400, Y: 0}, {X: 400, Y: 300}, {X: 0, Y: 300},
		},
		AreaM2: 12,
	}
	bedroom := Ring{
		Hash: "bedroom_hash",
		Points: []Point{
			{X: 400, Y: 0}, {X: 750, Y: 0}, {X: 750, Y: 300}, {X: 400, Y: 300},
		},
		AreaM2: 10.5,
	}
	rings := []Ring{living, bedroom}
	names := map[string]string{"living_hash": "客厅", "bedroom_hash": "主卧"}

	if !PointInPolygon(115, 55, living.Points) {
		t.Fatal("expected sofa coordinate to be inside living room")
	}
	if PointInPolygon(555, 100, living.Points) {
		t.Fatal("expected bed coordinate to be outside living room")
	}
	if !PointInPolygon(290, 300, living.Points) {
		t.Fatal("expected boundary point on wall to be inside living room")
	}

	h, ok := PickRoomForPoint(115, 55, rings, names, "三人沙发", 12)
	if !ok || h != "living_hash" {
		t.Fatalf("expected living_hash, got %q (ok=%v)", h, ok)
	}

	// Shared wall at x=400: disambiguate via item name containing room name
	h, ok = PickRoomForPoint(400, 150, rings, names, "主卧床头灯", 12)
	if !ok || h != "bedroom_hash" {
		t.Fatalf("expected bedroom_hash on shared wall via hint, got %q", h)
	}
}

func TestInferRoomsSixRoomDemoPlan(t *testing.T) {
	// 复刻默认演示户型的 6 间房几何：客厅(12㎡)、主卧(10.5㎡)、书房(8.4㎡)、阳台(6㎡)、卫生间(6.0㎡)、厨房(6.0㎡)
	rings := []Ring{
		{Hash: "living", AreaM2: 12.0, Points: []Point{{X: 0, Y: 0}, {X: 400, Y: 0}, {X: 400, Y: 300}, {X: 0, Y: 300}}},
		{Hash: "bedroom", AreaM2: 10.5, Points: []Point{{X: 400, Y: 0}, {X: 750, Y: 0}, {X: 750, Y: 300}, {X: 400, Y: 300}}},
		{Hash: "study", AreaM2: 8.4, Points: []Point{{X: 400, Y: 300}, {X: 750, Y: 300}, {X: 750, Y: 540}, {X: 400, Y: 540}}},
		{Hash: "balcony", AreaM2: 6.0, Points: []Point{{X: 0, Y: 300}, {X: 400, Y: 300}, {X: 400, Y: 450}, {X: 0, Y: 450}}},
		{Hash: "bathroom", AreaM2: 6.0, Points: []Point{{X: 750, Y: 0}, {X: 950, Y: 0}, {X: 950, Y: 300}, {X: 750, Y: 300}}},
		{Hash: "kitchen", AreaM2: 4.8, Points: []Point{{X: 750, Y: 300}, {X: 950, Y: 300}, {X: 950, Y: 540}, {X: 750, Y: 540}}},
	}
	openings := []OpeningSegment{
		{Kind: "door", X: 325, Y: 0, Width: 90},     // 客厅外墙入户门
		{Kind: "door", X: 400, Y: 150, Width: 80},   // 客厅-主卧门
		{Kind: "door", X: 180, Y: 300, Width: 100},  // 客厅-阳台门
		{Kind: "window", X: 290, Y: 300, Width: 140},
		{Kind: "window", X: 200, Y: 450, Width: 240}, // 阳台大外窗
		{Kind: "window", X: 580, Y: 0, Width: 160},   // 主卧外窗
		{Kind: "door", X: 550, Y: 300, Width: 80},    // 主卧-书房门
		{Kind: "window", X: 580, Y: 540, Width: 160}, // 书房外窗
		{Kind: "door", X: 750, Y: 150, Width: 75},    // 主卧-卫生间门
		{Kind: "window", X: 950, Y: 150, Width: 100}, // 卫生间小外窗
		{Kind: "door", X: 750, Y: 420, Width: 80},    // 书房-厨房门
		{Kind: "window", X: 950, Y: 420, Width: 120}, // 厨房外窗
	}

	inferred := InferRooms(rings, openings)
	if len(inferred) != 6 {
		t.Fatalf("expected 6 inferred rooms, got %d", len(inferred))
	}
	byHash := make(map[string]InferredRoom, len(inferred))
	for _, r := range inferred {
		if r.Name == "" || r.Kind == "" {
			t.Fatalf("room %s was not named: %+v", r.Hash, r)
		}
		byHash[r.Hash] = r
	}
	expected := map[string]string{
		"living":   "living",
		"bedroom":  "bedroom",
		"study":    "study",
		"balcony":  "balcony",
		"bathroom": "bathroom",
		"kitchen":  "kitchen",
	}
	for hash, wantKind := range expected {
		if got := byHash[hash].Kind; got != wantKind {
			t.Errorf("room %s: want kind %q, got %q (name=%q, reason=%q)", hash, wantKind, got, byHash[hash].Name, byHash[hash].Reason)
		}
	}
}
