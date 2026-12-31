package api

import (
	"fmt"
	"math"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"
	openapi_types "github.com/oapi-codegen/runtime/types"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
	storegen "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store/gen"
)

type agentRoom struct {
	Hash string `json:"hash"`
	Name string `json:"name"`
	Kind string `json:"kind"`
}

type agentDraftItem struct {
	Name     string  `json:"name"`
	TypeKey  string  `json:"typeKey"`
	RoomHash string  `json:"roomHash,omitempty"`
	X        float64 `json:"x"`
	Y        float64 `json:"y"`
	Rotation float64 `json:"rotation"`
}

type agentSuggestedItem struct {
	Name           string  `json:"name"`
	TypeKey        string  `json:"typeKey"`
	RoomHash       string  `json:"roomHash"`
	RoomName       string  `json:"roomName"`
	X              float64 `json:"x"`
	Y              float64 `json:"y"`
	Rotation       float64 `json:"rotation"`
	WallMounted    bool    `json:"wallMounted"`
	MatchedOpening bool    `json:"matchedOpening"`
}

type resolvedAgentItem struct {
	Name           string
	Type           ItemType
	RoomHash       *string
	X, Y           float64
	Rotation       float64
	WallID         *uuid.UUID
	WallOffset     *float64
	WallMounted    bool
	MatchedOpening bool
}

func (a *agentRequest) loadItemTypesTx() (map[string]ItemType, error) {
	rows, err := storegen.New(a.tx).ListItemTypes(a.ctx)
	if err != nil {
		return nil, err
	}
	out := make(map[string]ItemType, len(rows))
	for _, row := range rows {
		pubKey := store.PublicTypeKey(a.ctx, row.Key)
		if pubKey == "" {
			continue
		}
		typ, err := itemTypeFromRow(pubKey, row.Kind, row.Name, row.Icons, row.DefaultWidth, row.DefaultDepth, row.Mount, row.Capabilities, row.CapabilitiesVersion, row.Driver)
		if err != nil {
			return nil, err
		}
		out[typ.Key] = typ
	}
	return out, nil
}

// buildPreviewPlanGeometry 将切分后的墙体转换为临时 PlanWall/PlanOpening 与 OpeningSegment，
// 供房间推断、挂墙吸附和智能布局预览复用。
func buildPreviewPlanGeometry(pieces []agentWall) ([]PlanWall, []PlanOpening, []control.OpeningSegment) {
	walls := make([]PlanWall, 0, len(pieces))
	var openings []PlanOpening
	var segments []control.OpeningSegment

	for _, w := range pieces {
		wid := openapi_types.UUID(uuid.New())
		pw := PlanWall{
			ID:        wid,
			AX:        float64(w.AX),
			AY:        float64(w.AY),
			BX:        float64(w.BX),
			BY:        float64(w.BY),
			Thickness: float64(w.Thickness),
		}
		walls = append(walls, pw)
		dx, dy := pw.BX-pw.AX, pw.BY-pw.AY
		length := math.Hypot(dx, dy)
		if length < 1e-6 {
			continue
		}
		ux, uy := dx/length, dy/length
		for _, o := range w.Openings {
			height, sill := 210.0, 0.0
			if o.Kind == "window" {
				height, sill = 120.0, 90.0
			}
			openings = append(openings, PlanOpening{
				ID:     openapi_types.UUID(uuid.New()),
				WallID: wid,
				Kind:   o.Kind,
				Offset: float64(o.Offset),
				Width:  float64(o.Width),
				Height: height,
				Sill:   sill,
			})
			mid := float64(o.Offset) + float64(o.Width)/2
			segments = append(segments, control.OpeningSegment{
				Kind:  o.Kind,
				X:     pw.AX + ux*mid,
				Y:     pw.AY + uy*mid,
				Width: float64(o.Width),
			})
		}
	}
	return walls, openings, segments
}

func validateAgentRooms(rooms []agentRoom, rings []control.Ring) ([]agentRoom, error) {
	if len(rooms) > 64 {
		return nil, agentInvalid("房间命名数量超过限制。")
	}
	validHash := make(map[string]bool, len(rings))
	for _, r := range rings {
		validHash[r.Hash] = true
	}
	seen := make(map[string]bool, len(rooms))
	out := make([]agentRoom, 0, len(rooms))
	for i, rm := range rooms {
		h := strings.TrimSpace(rm.Hash)
		name := strings.TrimSpace(rm.Name)
		kind := strings.TrimSpace(rm.Kind)
		if !validHash[h] {
			return nil, agentInvalid(fmt.Sprintf("第 %d 个房间哈希与当前墙体不匹配。", i+1))
		}
		if seen[h] {
			return nil, agentInvalid("存在重复的房间命名。")
		}
		seen[h] = true
		if name == "" || utf8.RuneCountInString(name) > 24 {
			return nil, agentInvalid(fmt.Sprintf("第 %d 个房间名称须在 1–24 个字之间。", i+1))
		}
		if kind == "" {
			kind = string(gen.RoomKindLiving)
		}
		if !gen.RoomKind(kind).Valid() {
			return nil, agentInvalid(fmt.Sprintf("第 %d 个房间用途 %q 不合法。", i+1, kind))
		}
		out = append(out, agentRoom{Hash: h, Name: name, Kind: kind})
	}
	return out, nil
}

func resolveAgentItems(
	items []agentDraftItem,
	rings []control.Ring,
	rooms []agentRoom,
	walls []PlanWall,
	openings []PlanOpening,
	typeCache map[string]ItemType,
) ([]resolvedAgentItem, []string, error) {
	if len(items) > 120 {
		return nil, nil, agentInvalid("单次智能布局物品数量不能超过 120 件。")
	}
	ringByHash := make(map[string]*control.Ring, len(rings))
	for i := range rings {
		ringByHash[rings[i].Hash] = &rings[i]
	}
	roomNameByHash := make(map[string]string, len(rooms))
	for _, rm := range rooms {
		roomNameByHash[rm.Hash] = rm.Name
	}

	resolved := make([]resolvedAgentItem, 0, len(items))
	var placed []placedBox
	var conflicts []string

	for i, it := range items {
		name := strings.TrimSpace(it.Name)
		typeKey := strings.TrimSpace(it.TypeKey)
		if name == "" || utf8.RuneCountInString(name) > 64 {
			return nil, nil, agentInvalid(fmt.Sprintf("第 %d 件物品名称须在 1–64 个字符之间。", i+1))
		}
		typ, ok := typeCache[typeKey]
		if requiresMijiaBinding(typeKey) || typ.requiresMijiaBinding() {
			return nil, nil, agentInvalid(identityRequiresScan)
		}
		if !ok {
			return nil, nil, agentInvalid(fmt.Sprintf("第 %d 件物品类型 %q 不存在。", i+1, typeKey))
		}
		if math.IsNaN(it.X) || math.IsInf(it.X, 0) || math.IsNaN(it.Y) || math.IsInf(it.Y, 0) ||
			math.IsNaN(it.Rotation) || math.IsInf(it.Rotation, 0) {
			return nil, nil, agentInvalid(fmt.Sprintf("第 %d 件物品坐标或角度无效。", i+1))
		}
		if it.X < 0 || it.X > maxCoordinate || it.Y < 0 || it.Y > maxCoordinate {
			return nil, nil, agentInvalid(fmt.Sprintf("第 %d 件物品坐标超出 0–5000 厘米范围。", i+1))
		}

		var roomHash *string
		if h := strings.TrimSpace(it.RoomHash); h != "" {
			if _, ok := ringByHash[h]; !ok {
				return nil, nil, agentInvalid(fmt.Sprintf("第 %d 件物品指定的房间不存在。", i+1))
			}
			roomHash = &h
		} else if h, ok := control.PickRoomForPoint(it.X, it.Y, rings, roomNameByHash, name, 12); ok {
			roomHash = &h
		}

		px, py, rot := it.X, it.Y, normalizeRotationDeg(it.Rotation)
		var wallID *uuid.UUID
		var wallOffset *float64
		wallMounted := false
		matchedOpening := false

		if typ.Mount == "wall" {
			var ring *control.Ring
			if roomHash != nil {
				ring = ringByHash[*roomHash]
			}
			wid, woff, sx, sy, srot, mOpen, snapped := snapWallMountedItem(it.X, it.Y, typ, walls, openings, ring)
			if snapped {
				wallID = wid
				wallOffset = woff
				px = sx
				py = sy
				rot = normalizeRotationDeg(srot)
				wallMounted = true
				matchedOpening = mOpen
				if roomHash == nil {
					if h, ok := control.PickRoomForPoint(px, py, rings, roomNameByHash, name, 12); ok {
						roomHash = &h
					}
				}
			} else {
				conflicts = append(conflicts, fmt.Sprintf("「%s」为挂墙设备，附近未找到可吸附墙面", name))
			}
		}

		box := placedBox{Name: name, Mount: typ.Mount, X: px, Y: py, Width: typ.DefaultWidth, Depth: typ.DefaultDepth, RotDeg: rot}
		if typ.Mount == "floor" {
			for _, other := range placed {
				if detectFloorOverlap(box, other) {
					conflicts = append(conflicts, fmt.Sprintf("「%s」与「%s」位置存在重叠", name, other.Name))
					break
				}
			}
		}
		placed = append(placed, box)
		resolved = append(resolved, resolvedAgentItem{
			Name:           name,
			Type:           typ,
			RoomHash:       roomHash,
			X:              math.Round(px*10) / 10,
			Y:              math.Round(py*10) / 10,
			Rotation:       rot,
			WallID:         wallID,
			WallOffset:     wallOffset,
			WallMounted:    wallMounted,
			MatchedOpening: matchedOpening,
		})
	}
	return resolved, conflicts, nil
}

// buildSmartLayoutSuggestions 根据推断/确认后的房间用途、墙体、门窗几何与碰撞检测，
// 为每个房间生成一组无重叠、已自动归属房间且挂墙设备已匹配门窗墙面的建议布局。
func buildSmartLayoutSuggestions(
	inferred []control.InferredRoom,
	overrides []agentRoom,
	rings []control.Ring,
	walls []PlanWall,
	openings []PlanOpening,
	typeCache map[string]ItemType,
) []agentSuggestedItem {
	ringByHash := make(map[string]*control.Ring, len(rings))
	for i := range rings {
		ringByHash[rings[i].Hash] = &rings[i]
	}
	overrideByHash := make(map[string]agentRoom, len(overrides))
	for _, rm := range overrides {
		overrideByHash[rm.Hash] = rm
	}

	wallByID := make(map[uuid.UUID]PlanWall, len(walls))
	for _, w := range walls {
		wallByID[uuid.UUID(w.ID)] = w
	}

	var suggestions []agentSuggestedItem
	var placed []placedBox

	addFloor := func(roomHash, roomName, typeKey, itemName string, candidates [][3]float64, ring *control.Ring) {
		typ, ok := typeCache[typeKey]
		if !ok || typ.requiresMijiaBinding() {
			return
		}
		for _, c := range candidates {
			x, y, rot := math.Round(c[0]), math.Round(c[1]), normalizeRotationDeg(c[2])
			if x < 10 || x > maxCoordinate-10 || y < 10 || y > maxCoordinate-10 {
				continue
			}
			if !control.PointInPolygon(x, y, ring.Points) {
				continue
			}
			box := placedBox{Name: itemName, Mount: typ.Mount, X: x, Y: y, Width: typ.DefaultWidth, Depth: typ.DefaultDepth, RotDeg: rot}
			clash := false
			for _, other := range placed {
				if detectFloorOverlap(box, other) {
					clash = true
					break
				}
			}
			if clash {
				continue
			}
			placed = append(placed, box)
			suggestions = append(suggestions, agentSuggestedItem{
				Name:     itemName,
				TypeKey:  typeKey,
				RoomHash: roomHash,
				RoomName: roomName,
				X:        x,
				Y:        y,
				Rotation: rot,
			})
			return
		}
	}

	addWallItem := func(roomHash, roomName, typeKey, itemName string, targetX, targetY float64, ring *control.Ring) {
		typ, ok := typeCache[typeKey]
		if !ok || typ.requiresMijiaBinding() {
			return
		}
		_, _, sx, sy, srot, matchedOpening, snapped := snapWallMountedItem(targetX, targetY, typ, walls, openings, ring)
		if !snapped {
			return
		}
		suggestions = append(suggestions, agentSuggestedItem{
			Name:           itemName,
			TypeKey:        typeKey,
			RoomHash:       roomHash,
			RoomName:       roomName,
			X:              math.Round(sx*10) / 10,
			Y:              math.Round(sy*10) / 10,
			Rotation:       normalizeRotationDeg(srot),
			WallMounted:    true,
			MatchedOpening: matchedOpening,
		})
	}

	// 找到贴靠该房间的特定类型门窗中点
	findRoomOpeningPoint := func(ring *control.Ring, kind string, exteriorOnly bool) (float64, float64, bool) {
		for _, op := range openings {
			if op.Kind != kind {
				continue
			}
			w, ok := wallByID[uuid.UUID(op.WallID)]
			if !ok || !wallBordersRing(w, ring) {
				continue
			}
			dx, dy := w.BX-w.AX, w.BY-w.AY
			length := math.Hypot(dx, dy)
			if length < 1e-6 {
				continue
			}
			mid := op.Offset + op.Width/2
			ox := w.AX + (dx/length)*mid
			oy := w.AY + (dy/length)*mid
			if exteriorOnly {
				adj := 0
				for _, r := range rings {
					if control.DistanceToPolygonEdges(ox, oy, r.Points) <= 12 {
						adj++
					}
				}
				if adj != 1 {
					continue
				}
			}
			return ox, oy, true
		}
		return 0, 0, false
	}

	for _, ir := range inferred {
		ring := ringByHash[ir.Hash]
		if ring == nil {
			continue
		}
		name, kind := ir.Name, ir.Kind
		if ov, ok := overrideByHash[ir.Hash]; ok {
			name, kind = ov.Name, ov.Kind
		}
		minX, minY, maxX, maxY := control.RingBounds(ring.Points)
		cx, cy := ir.CenterX, ir.CenterY
		w, h := maxX-minX, maxY-minY

		switch kind {
		case "living":
			addFloor(ir.Hash, name, "ceiling_light", name+"主灯", [][3]float64{{cx, cy, 0}}, ring)
			addFloor(ir.Hash, name, "sofa", "三人沙发", [][3]float64{
				{minX + w*0.35, minY + 55, 0},
				{cx, minY + 60, 0},
				{cx, cy, 0},
			}, ring)
			addFloor(ir.Hash, name, "table", "茶几", [][3]float64{
				{minX + w*0.35, minY + 145, 0},
				{cx, cy, 0},
			}, ring)
			addFloor(ir.Hash, name, "smart_tv", name+"电视", [][3]float64{
				{minX + w*0.35, maxY - 25, 180},
				{cx, maxY - 25, 180},
			}, ring)
			addFloor(ir.Hash, name, "ac", name+"空调", [][3]float64{
				{minX + w*0.65, minY + 28, 0},
				{maxX - 35, cy, 90},
			}, ring)
			addFloor(ir.Hash, name, "sensor_th", name+"温湿度", [][3]float64{
				{maxX - 25, minY + h*0.4, 0},
				{minX + 25, minY + h*0.4, 0},
			}, ring)
			if wx, wy, ok := findRoomOpeningPoint(ring, "window", false); ok {
				addWallItem(ir.Hash, name, "curtain", name+"窗帘", wx, wy, ring)
			}
			if dx, dy, ok := findRoomOpeningPoint(ring, "door", true); ok {
				addWallItem(ir.Hash, name, "smart_lock", "入户门锁", dx, dy, ring)
			}

		case "bedroom":
			addFloor(ir.Hash, name, "ceiling_light", name+"主灯", [][3]float64{{cx, cy, 0}}, ring)
			addFloor(ir.Hash, name, "bed", name+"双人床", [][3]float64{
				{cx, minY + 110, 0},
				{cx, cy, 0},
			}, ring)
			addFloor(ir.Hash, name, "wardrobe", name+"衣柜", [][3]float64{
				{cx, maxY - 38, 180},
				{minX + 38, cy, 270},
			}, ring)
			addFloor(ir.Hash, name, "lamp", name+"床头灯", [][3]float64{
				{minX + 35, minY + 45, 0},
				{maxX - 35, minY + 45, 0},
			}, ring)
			addFloor(ir.Hash, name, "ac", name+"空调", [][3]float64{
				{maxX - 30, cy, 90},
				{minX + 30, cy, 270},
			}, ring)
			if wx, wy, ok := findRoomOpeningPoint(ring, "window", false); ok {
				addWallItem(ir.Hash, name, "curtain", name+"窗帘", wx, wy, ring)
			}

		case "study":
			addFloor(ir.Hash, name, "ceiling_light", name+"主灯", [][3]float64{{cx, cy, 0}}, ring)
			addFloor(ir.Hash, name, "desk", name+"书桌", [][3]float64{
				{cx, maxY - 45, 180},
				{cx, minY + 45, 0},
				{cx, cy, 0},
			}, ring)
			addFloor(ir.Hash, name, "desk_lamp", name+"台灯", [][3]float64{
				{cx + 35, maxY - 50, 0},
				{cx, cy, 0},
			}, ring)
			addFloor(ir.Hash, name, "purifier", "空气净化器", [][3]float64{
				{minX + 35, minY + 40, 0},
				{maxX - 35, minY + 40, 0},
			}, ring)
			addWallItem(ir.Hash, name, "light_strip", name+"灯带", cx, maxY, ring)

		case "balcony":
			if wx, wy, ok := findRoomOpeningPoint(ring, "window", false); ok {
				addWallItem(ir.Hash, name, "smart_window", name+"推窗器", wx, wy, ring)
			} else {
				addWallItem(ir.Hash, name, "smart_window", name+"推窗器", cx, maxY, ring)
			}

		case "bathroom":
			addFloor(ir.Hash, name, "ceiling_light", name+"主灯", [][3]float64{{cx, cy, 0}}, ring)
			addFloor(ir.Hash, name, "humidifier", name+"加湿器", [][3]float64{
				{cx, minY + h*0.6, 0},
				{cx, cy, 0},
			}, ring)

		case "kitchen":
			addFloor(ir.Hash, name, "ceiling_light", name+"主灯", [][3]float64{{cx, cy, 0}}, ring)
			addFloor(ir.Hash, name, "smart_plug", name+"智能插座", [][3]float64{
				{maxX - 30, cy, 0},
				{cx, cy, 0},
			}, ring)

		case "hallway":
			addFloor(ir.Hash, name, "ceiling_light", name+"吸顶灯", [][3]float64{{cx, cy, 0}}, ring)
			if dx, dy, ok := findRoomOpeningPoint(ring, "door", true); ok {
				addWallItem(ir.Hash, name, "smart_lock", "入户门锁", dx, dy, ring)
			}
		}
	}

	return suggestions
}
