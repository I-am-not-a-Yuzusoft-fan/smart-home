package api

import (
	"math"
	"strings"
	"testing"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/google/uuid"
)

func roomForTest(w, h float64) *placementScene {
	r := control.Ring{Hash: "study", Points: []control.Point{{X: 0, Y: 0}, {X: w, Y: 0}, {X: w, Y: h}, {X: 0, Y: h}}}
	l := agentLayout{known: map[string]roomHint{"study": {Name: "书房"}}}
	l.result.Rings = []control.Ring{r}
	for i, p := range r.Points {
		q := r.Points[(i+1)%4]
		l.lines = append(l.lines, PlanWall{ID: uuid.New(), AX: p.X, AY: p.Y, BX: q.X, BY: q.Y, Thickness: 10})
	}
	return newPlacementScene(l, nil, nil)
}

func objectForTest(name, key string, x, y, w, d float64) furnitureMove {
	return furnitureMove{ID: uuid.New(), TypeKey: key, Name: name, FromX: x, FromY: y, box: placedBox{Name: name, Mount: "floor", X: x, Y: y, Width: w, Depth: d}}
}

func TestAgentSpace(t *testing.T) {
	desk := objectForTest("书房书桌", "desk", 130, 195, 140, 70)
	lamp := objectForTest("书房台灯", "desk_lamp", 105, 188, 24, 24)
	purifier := objectForTest("空气净化器", "purifier", 30, 40, 30, 30)
	bed := objectForTest("双人床", "bed", 240, 142, 200, 180)
	study := roomForTest(360, 240)
	layout := study.layout
	door := PlanOpening{Kind: "door", WallID: layout.lines[0].ID, Offset: 77, Width: 88}
	fixture := newPlacementScene(layout, []furnitureMove{desk, lamp, purifier}, []PlanOpening{door})
	r := layout.result.Rings[0]
	if conflict := fixture.blocker(bed, bed.FromX, bed.FromY, nil); !strings.Contains(conflict, "书房书桌") {
		t.Errorf("bed would overlap the desk: %q", conflict)
	}
	if conflict := fixture.blocker(purifier, 122, 32, nil); !strings.Contains(conflict, "门") {
		t.Errorf("door clearance: %q", conflict)
	}
	if conflict := fixture.blocker(purifier, 50, 18, nil); !strings.Contains(conflict, "墙") {
		t.Errorf("wall thickness: %q", conflict)
	}
	if conflict := fixture.blocker(purifier, 130, 195, nil); !strings.Contains(conflict, "书房书桌") {
		t.Errorf("small appliance is not a table lamp: %q", conflict)
	}
	if _, _, ok := fixture.findSpace(r, bed, nil, "", false); ok {
		t.Fatal("oversized bed cannot be forced into the study")
	}
	x, y, ok := fixture.findSpace(r, purifier, &desk, "right", true)
	if !ok || x < 215 || y < 132 || x < 327 && y < 207 || fixture.blocker(purifier, x, y, nil) != "" {
		t.Fatalf("right of the desk against a wall: %v (%v,%v)", ok, x, y)
	}
	x2, y2, ok := fixture.findSpace(r, purifier, &desk, "right", true)
	if !ok || x != x2 || y != y2 {
		t.Fatal("position must be stable for preview and approval")
	}
	x, y, ok = fixture.findSpace(r, lamp, &desk, "left", false)
	if !ok || x >= desk.FromX || fixture.blocker(lamp, x-10, y, nil) != "" {
		t.Fatalf("left of desk, then nudge left: %v (%v,%v)", ok, x, y)
	}
	x, y, ok = study.findSpace(r, bed, nil, "bottomRight", true)
	if !ok || math.Abs(x-253) > 1 || math.Abs(y-143) > 1 {
		t.Fatalf("bottom-right corner with clearance: %v (%v,%v)", ok, x, y)
	}
	// If the corner is unavailable, never silently place it at the opposite corner.
	bigger := roomForTest(720, 480)
	blocked := newPlacementScene(bigger.layout, []furnitureMove{objectForTest("衣柜", "wardrobe", 620, 390, 190, 170)}, nil)
	if _, _, ok := blocked.findSpace(bigger.layout.result.Rings[0], bed, nil, "bottomRight", true); ok {
		t.Fatal("requested corner is occupied")
	}
}
