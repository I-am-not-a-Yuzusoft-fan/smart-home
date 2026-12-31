package api

import (
	"testing"

	"github.com/google/uuid"
	openapi_types "github.com/oapi-codegen/runtime/types"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
)

func TestSnapWallMountedItemsAllFiveDevices(t *testing.T) {
	livingWinWallID := openapi_types.UUID(uuid.New())
	livingDoorWallID := openapi_types.UUID(uuid.New())
	bedroomWinWallID := openapi_types.UUID(uuid.New())
	studyWallID := openapi_types.UUID(uuid.New())
	balconyWinWallID := openapi_types.UUID(uuid.New())

	walls := []PlanWall{
		{ID: livingDoorWallID, AX: 0, AY: 0, BX: 400, BY: 0, Thickness: 12},
		{ID: livingWinWallID, AX: 400, AY: 300, BX: 0, BY: 300, Thickness: 12},
		{ID: bedroomWinWallID, AX: 400, AY: 0, BX: 750, BY: 0, Thickness: 12},
		{ID: studyWallID, AX: 750, AY: 540, BX: 400, BY: 540, Thickness: 12},
		{ID: balconyWinWallID, AX: 400, AY: 450, BX: 0, BY: 450, Thickness: 12},
	}
	openings := []PlanOpening{
		{ID: openapi_types.UUID(uuid.New()), WallID: livingDoorWallID, Kind: "door", Offset: 280, Width: 90},
		{ID: openapi_types.UUID(uuid.New()), WallID: livingWinWallID, Kind: "window", Offset: 80, Width: 180},
		{ID: openapi_types.UUID(uuid.New()), WallID: bedroomWinWallID, Kind: "window", Offset: 100, Width: 180},
		{ID: openapi_types.UUID(uuid.New()), WallID: balconyWinWallID, Kind: "window", Offset: 100, Width: 200},
	}

	livingRing := &control.Ring{Hash: "living", Points: []control.Point{{X: 0, Y: 0}, {X: 400, Y: 0}, {X: 400, Y: 300}, {X: 0, Y: 300}}}
	bedroomRing := &control.Ring{Hash: "bedroom", Points: []control.Point{{X: 400, Y: 0}, {X: 750, Y: 0}, {X: 750, Y: 300}, {X: 400, Y: 300}}}
	studyRing := &control.Ring{Hash: "study", Points: []control.Point{{X: 400, Y: 300}, {X: 750, Y: 300}, {X: 750, Y: 540}, {X: 400, Y: 540}}}
	balconyRing := &control.Ring{Hash: "balcony", Points: []control.Point{{X: 0, Y: 300}, {X: 400, Y: 300}, {X: 400, Y: 450}, {X: 0, Y: 450}}}

	cases := []struct {
		name           string
		typ            ItemType
		x, y           float64
		ring           *control.Ring
		wantWallID     openapi_types.UUID
		wantOpenMatch  bool
	}{
		{
			name: "客厅窗帘",
			typ:  ItemType{Key: "curtain", Mount: "wall", DefaultWidth: 200},
			x:    290, y: 300, ring: livingRing,
			wantWallID: livingWinWallID, wantOpenMatch: true,
		},
		{
			name: "主卧窗帘",
			typ:  ItemType{Key: "curtain", Mount: "wall", DefaultWidth: 200},
			x:    580, y: 0, ring: bedroomRing,
			wantWallID: bedroomWinWallID, wantOpenMatch: true,
		},
		{
			name: "入户门锁",
			typ:  ItemType{Key: "smart_lock", Mount: "wall", DefaultWidth: 20},
			x:    325, y: 0, ring: livingRing,
			wantWallID: livingDoorWallID, wantOpenMatch: true,
		},
		{
			name: "书房灯带",
			typ:  ItemType{Key: "light_strip", Mount: "wall", DefaultWidth: 120},
			x:    580, y: 540, ring: studyRing,
			wantWallID: studyWallID, wantOpenMatch: false,
		},
		{
			name: "阳台推窗器",
			typ:  ItemType{Key: "smart_window", Mount: "wall", DefaultWidth: 30},
			x:    200, y: 450, ring: balconyRing,
			wantWallID: balconyWinWallID, wantOpenMatch: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			wid, woff, _, _, _, matchedOpening, snapped := snapWallMountedItem(tc.x, tc.y, tc.typ, walls, openings, tc.ring)
			if !snapped || wid == nil || woff == nil {
				t.Fatalf("expected %s to snap to wall", tc.name)
			}
			if *wid != uuid.UUID(tc.wantWallID) {
				t.Fatalf("expected wall %s, got %s", tc.wantWallID, *wid)
			}
			if matchedOpening != tc.wantOpenMatch {
				t.Fatalf("expected matchedOpening=%v, got %v", tc.wantOpenMatch, matchedOpening)
			}
		})
	}
}

func TestDetectFloorOverlapAndSmartLayoutSuggestions(t *testing.T) {
	sofa := placedBox{Name: "三人沙发", Mount: "floor", X: 115, Y: 55, Width: 200, Depth: 80}
	clashSofa := placedBox{Name: "重叠沙发", Mount: "floor", X: 140, Y: 60, Width: 200, Depth: 80}
	desk := placedBox{Name: "书桌", Mount: "floor", X: 530, Y: 495, Width: 140, Depth: 70}
	deskLamp := placedBox{Name: "书房台灯", Mount: "floor", X: 550, Y: 490, Width: 24, Depth: 24}

	if !detectFloorOverlap(sofa, clashSofa) {
		t.Fatal("expected overlapping sofas to be detected")
	}
	if detectFloorOverlap(desk, deskLamp) {
		t.Fatal("expected tabletop desk lamp on desk not to trigger floor overlap")
	}

	// 验证 Agent 智能推荐布局能生成无重叠、自动归属房间且自动挂墙的完整方案
	pieces, result, err := validateAgentPlan([]agentWall{
		{AX: 0, AY: 0, BX: 400, BY: 0, Thickness: 12, Openings: []agentOpening{{Kind: "door", Offset: 280, Width: 90}}},
		{AX: 400, AY: 0, BX: 750, BY: 0, Thickness: 12, Openings: []agentOpening{{Kind: "window", Offset: 100, Width: 160}}},
		{AX: 0, AY: 0, BX: 0, BY: 300, Thickness: 12},
		{AX: 400, AY: 0, BX: 400, BY: 300, Thickness: 12, Openings: []agentOpening{{Kind: "door", Offset: 110, Width: 80}}},
		{AX: 750, AY: 0, BX: 750, BY: 300, Thickness: 12},
		{AX: 0, AY: 300, BX: 400, BY: 300, Thickness: 12, Openings: []agentOpening{{Kind: "window", Offset: 80, Width: 160}}},
		{AX: 400, AY: 300, BX: 750, BY: 300, Thickness: 12},
	})
	if err != nil {
		t.Fatalf("validateAgentPlan failed: %v", err)
	}
	pWalls, pOpenings, segs := buildPreviewPlanGeometry(pieces)
	inferred := control.InferRooms(result.Rings, segs)
	if len(inferred) != 2 {
		t.Fatalf("expected 2 inferred rooms, got %d", len(inferred))
	}

	typeCache := map[string]ItemType{
		"ceiling_light": {Key: "ceiling_light", Kind: "device", Mount: "ceiling", DefaultWidth: 40, DefaultDepth: 40},
		"sofa":          {Key: "sofa", Kind: "furniture", Mount: "floor", DefaultWidth: 180, DefaultDepth: 80},
		"table":         {Key: "table", Kind: "furniture", Mount: "floor", DefaultWidth: 100, DefaultDepth: 55},
		"smart_tv":      {Key: "smart_tv", Kind: "device", Mount: "floor", DefaultWidth: 120, DefaultDepth: 25},
		"ac":            {Key: "ac", Kind: "device", Mount: "floor", DefaultWidth: 85, DefaultDepth: 30},
		"sensor_th":     {Key: "sensor_th", Kind: "device", Mount: "floor", DefaultWidth: 20, DefaultDepth: 20},
		"curtain":       {Key: "curtain", Kind: "device", Mount: "wall", DefaultWidth: 160, DefaultDepth: 10},
		"smart_lock":    {Key: "smart_lock", Kind: "device", Mount: "wall", DefaultWidth: 20, DefaultDepth: 10},
		"bed":           {Key: "bed", Kind: "furniture", Mount: "floor", DefaultWidth: 180, DefaultDepth: 200},
		"wardrobe":      {Key: "wardrobe", Kind: "furniture", Mount: "floor", DefaultWidth: 140, DefaultDepth: 60},
		"lamp":          {Key: "lamp", Kind: "device", Mount: "floor", DefaultWidth: 30, DefaultDepth: 30},
	}

	suggestions := buildSmartLayoutSuggestions(inferred, nil, result.Rings, pWalls, pOpenings, typeCache)
	if len(suggestions) < 6 {
		t.Fatalf("expected rich smart layout suggestions, got %d", len(suggestions))
	}
	wallMounted := 0
	for _, s := range suggestions {
		if s.RoomHash == "" {
			t.Errorf("suggested item %q has empty roomHash", s.Name)
		}
		if s.WallMounted {
			wallMounted++
		}
	}
	if wallMounted < 3 {
		t.Fatalf("expected at least 3 wall-mounted suggestions (2 curtains + 1 lock), got %d", wallMounted)
	}
}
