package api

import (
	"math"

	"github.com/google/uuid"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
)

func preferredOpeningKind(typeKey string) string {
	switch typeKey {
	case "curtain", "smart_window":
		return "window"
	case "smart_lock", "door_sensor":
		return "door"
	default:
		return ""
	}
}

func projectPointOnPlanWall(px, py float64, w PlanWall) (t, dist, length, projX, projY float64) {
	dx, dy := w.BX-w.AX, w.BY-w.AY
	length = math.Hypot(dx, dy)
	if length < 1e-6 {
		return 0, math.Hypot(px-w.AX, py-w.AY), 0, w.AX, w.AY
	}
	t = ((px-w.AX)*dx + (py-w.AY)*dy) / (length * length)
	if t < 0 {
		t = 0
	} else if t > 1 {
		t = 1
	}
	projX = w.AX + t*dx
	projY = w.AY + t*dy
	dist = math.Hypot(px-projX, py-projY)
	return t, dist, length, projX, projY
}

func wallBordersRing(w PlanWall, ring *control.Ring) bool {
	if ring == nil || len(ring.Points) < 3 {
		return false
	}
	mx := (w.AX + w.BX) / 2
	my := (w.AY + w.BY) / 2
	return control.DistanceToPolygonEdges(mx, my, ring.Points) <= 12
}

// snapWallMountedItem 将挂墙类型物品（如窗帘、智能门锁、推窗器、灯带）吸附到最合适的直墙上：
//   - 窗帘 / 推窗器优先匹配附近的窗户所在墙面；
//   - 门锁 / 门窗传感器优先匹配附近的门所在墙面；
//   - 灯带或无对应门窗时吸附到最近的直墙（优先同房间、宽度足够的墙）。
func snapWallMountedItem(
	x, y float64,
	typ ItemType,
	walls []PlanWall,
	openings []PlanOpening,
	roomRing *control.Ring,
) (wallID *uuid.UUID, wallOffset *float64, outX, outY, outRot float64, matchedOpening bool, snapped bool) {
	if typ.Mount != "wall" || len(walls) == 0 {
		return nil, nil, x, y, 0, false, false
	}

	wallByID := make(map[uuid.UUID]PlanWall, len(walls))
	for _, w := range walls {
		if math.Abs(w.ArcExtent) >= 0.5 {
			continue
		}
		wallByID[uuid.UUID(w.ID)] = w
	}

	// Pass 1: 优先按设备语义匹配门/窗开口所在墙面
	if pref := preferredOpeningKind(typ.Key); pref != "" {
		bestScore := math.Inf(1)
		var bestWall PlanWall
		var bestOpening PlanOpening
		found := false

		for _, op := range openings {
			if op.Kind != pref {
				continue
			}
			w, ok := wallByID[uuid.UUID(op.WallID)]
			if !ok {
				continue
			}
			dx, dy := w.BX-w.AX, w.BY-w.AY
			length := math.Hypot(dx, dy)
			if length < 1e-6 {
				continue
			}
			ux, uy := dx/length, dy/length
			// 计算点到开口线段的最短距离
			oax := w.AX + ux*op.Offset
			oay := w.AY + uy*op.Offset
			obx := w.AX + ux*(op.Offset+op.Width)
			oby := w.AY + uy*(op.Offset+op.Width)
			_, distOpen, _, _, _ := projectPointOnPlanWall(x, y, PlanWall{AX: oax, AY: oay, BX: obx, BY: oby})
			borders := wallBordersRing(w, roomRing)
			maxDist := 120.0
			if borders {
				maxDist = 200.0
			}
			if distOpen > maxDist {
				continue
			}
			score := distOpen
			if borders {
				score -= 40.0
			}
			if length < typ.DefaultWidth {
				score += 50.0
			}
			if score < bestScore {
				bestScore = score
				bestWall = w
				bestOpening = op
				found = true
			}
		}

		if found {
			t, _, length, _, _ := projectPointOnPlanWall(x, y, bestWall)
			projOffset := t * length
			// 若原始坐标已贴近该开口附近则尽量保持沿墙偏移；否则居中对齐开口
			offset := projOffset
			if projOffset < bestOpening.Offset-typ.DefaultWidth || projOffset > bestOpening.Offset+bestOpening.Width {
				offset = bestOpening.Offset + (bestOpening.Width-typ.DefaultWidth)/2
			}
			px, py, rot, clamped := placeOnWall(bestWall, offset, typ.DefaultWidth)
			id := uuid.UUID(bestWall.ID)
			return &id, &clamped, px, py, rot, true, true
		}
	}

	// Pass 2: 退化为吸附到最近的直墙
	bestScore := math.Inf(1)
	var bestWall PlanWall
	bestOffset := 0.0
	found := false

	for _, w := range walls {
		if math.Abs(w.ArcExtent) >= 0.5 {
			continue
		}
		t, dist, length, _, _ := projectPointOnPlanWall(x, y, w)
		if length < 1e-6 {
			continue
		}
		borders := wallBordersRing(w, roomRing)
		maxDist := 100.0
		if borders {
			maxDist = 180.0
		}
		if dist > maxDist {
			continue
		}
		score := dist
		if borders {
			score -= 30.0
		}
		if length < typ.DefaultWidth {
			score += 60.0
		}
		if score < bestScore {
			bestScore = score
			bestWall = w
			bestOffset = t * length
			found = true
		}
	}

	if !found {
		return nil, nil, x, y, 0, false, false
	}
	px, py, rot, clamped := placeOnWall(bestWall, bestOffset, typ.DefaultWidth)
	id := uuid.UUID(bestWall.ID)
	return &id, &clamped, px, py, rot, false, true
}

type placedBox struct {
	Name   string
	Mount  string
	X, Y   float64
	Width  float64
	Depth  float64
	RotDeg float64
}

func isTabletopItem(width, depth float64) bool {
	return width <= 40 && depth <= 40
}

func itemAABB(b placedBox) (minX, minY, maxX, maxY float64) {
	rad := b.RotDeg * math.Pi / 180
	c := math.Abs(math.Cos(rad))
	s := math.Abs(math.Sin(rad))
	hw := (b.Width*c + b.Depth*s) / 2
	hh := (b.Width*s + b.Depth*c) / 2
	return b.X - hw, b.Y - hh, b.X + hw, b.Y + hh
}

// detectFloorOverlap 检测两个落地家具/大型设备是否存在明显重叠（留出 10% 容差，忽略桌面小物与吸顶/挂墙设备）。
func detectFloorOverlap(a, b placedBox) bool {
	if a.Mount != "floor" || b.Mount != "floor" {
		return false
	}
	if isTabletopItem(a.Width, a.Depth) || isTabletopItem(b.Width, b.Depth) {
		return false
	}
	ax1, ay1, ax2, ay2 := itemAABB(a)
	bx1, by1, bx2, by2 := itemAABB(b)
	// 收缩 4 cm 容差，允许紧邻摆放（如沙发旁茶几/边柜）
	const pad = 4.0
	return ax1+pad < bx2-pad && ax2-pad > bx1+pad && ay1+pad < by2-pad && ay2-pad > by1+pad
}

// normalizeRotationDeg 把角度归一化到 [0, 360) 范围。
func normalizeRotationDeg(deg float64) float64 {
	r := math.Mod(deg, 360)
	if r < 0 {
		r += 360
	}
	if r >= 360 {
		r = 0
	}
	return math.Round(r*100) / 100
}
