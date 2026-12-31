package control

import (
	"fmt"
	"math"
	"sort"
	"strings"
)

// PointInPolygon 判断点 (x, y) 是否落在闭合多边形 ring 内（含边界与顶点）。
// 与前端 geometry.ts 的 pointInPolygon 保持一致：射线法 + 边上容差。
func PointInPolygon(x, y float64, ring []Point) bool {
	if len(ring) < 3 {
		return false
	}
	inside := false
	for i, j := 0, len(ring)-1; i < len(ring); j, i = i, i+1 {
		a := ring[j]
		b := ring[i]
		if pointOnSegment(x, y, a.X, a.Y, b.X, b.Y, 1e-6) {
			return true
		}
		if (a.Y > y) != (b.Y > y) {
			hitX := a.X + ((y-a.Y)*(b.X-a.X))/(b.Y-a.Y)
			if x < hitX {
				inside = !inside
			}
		}
	}
	return inside
}

func pointOnSegment(px, py, ax, ay, bx, by, eps float64) bool {
	cross := (bx-ax)*(py-ay) - (by-ay)*(px-ax)
	lenSq := (bx-ax)*(bx-ax) + (by-ay)*(by-ay)
	if lenSq == 0 {
		return math.Hypot(px-ax, py-ay) <= eps
	}
	if math.Abs(cross)/math.Sqrt(lenSq) > eps {
		return false
	}
	return px >= math.Min(ax, bx)-eps && px <= math.Max(ax, bx)+eps &&
		py >= math.Min(ay, by)-eps && py <= math.Max(ay, by)+eps
}

// RingCentroid 返回多边形的质心（优先使用面积加权质心，退化时取顶点均值）。
func RingCentroid(ring []Point) (float64, float64) {
	if len(ring) == 0 {
		return 0, 0
	}
	var area2, cx, cy float64
	for i := range ring {
		p := ring[i]
		q := ring[(i+1)%len(ring)]
		cross := p.X*q.Y - q.X*p.Y
		area2 += cross
		cx += (p.X + q.X) * cross
		cy += (p.Y + q.Y) * cross
	}
	if math.Abs(area2) > 1e-6 {
		return cx / (3 * area2), cy / (3 * area2)
	}
	var sx, sy float64
	for _, p := range ring {
		sx += p.X
		sy += p.Y
	}
	return sx / float64(len(ring)), sy / float64(len(ring))
}

// RingBounds 返回多边形的轴对齐包围盒。
func RingBounds(ring []Point) (minX, minY, maxX, maxY float64) {
	if len(ring) == 0 {
		return 0, 0, 0, 0
	}
	minX, maxX = ring[0].X, ring[0].X
	minY, maxY = ring[0].Y, ring[0].Y
	for _, p := range ring[1:] {
		if p.X < minX {
			minX = p.X
		}
		if p.X > maxX {
			maxX = p.X
		}
		if p.Y < minY {
			minY = p.Y
		}
		if p.Y > maxY {
			maxY = p.Y
		}
	}
	return minX, minY, maxX, maxY
}

// DistanceToPolygonEdges 返回点到多边形边界的最短距离。
func DistanceToPolygonEdges(x, y float64, ring []Point) float64 {
	if len(ring) < 2 {
		return math.Inf(1)
	}
	best := math.Inf(1)
	for i := range ring {
		a := ring[i]
		b := ring[(i+1)%len(ring)]
		d := distanceToSegment(x, y, a.X, a.Y, b.X, b.Y)
		if d < best {
			best = d
		}
	}
	return best
}

func distanceToSegment(px, py, ax, ay, bx, by float64) float64 {
	dx, dy := bx-ax, by-ay
	lenSq := dx*dx + dy*dy
	if lenSq == 0 {
		return math.Hypot(px-ax, py-ay)
	}
	t := ((px-ax)*dx + (py-ay)*dy) / lenSq
	if t < 0 {
		t = 0
	} else if t > 1 {
		t = 1
	}
	return math.Hypot(px-(ax+t*dx), py-(ay+t*dy))
}

// FindRoomsForPoint 返回所有包含点 (x, y) 的闭合房间（点在共享墙边上时可能命中多个）。
// 若点未直接落在任何房间内，但距某个房间边界 <= edgeTol（厘米），则返回距离最近的房间。
func FindRoomsForPoint(x, y float64, rings []Ring, edgeTol float64) []Ring {
	var hits []Ring
	for _, r := range rings {
		if PointInPolygon(x, y, r.Points) {
			hits = append(hits, r)
		}
	}
	if len(hits) > 0 || edgeTol <= 0 {
		return hits
	}
	bestDist := edgeTol
	bestIdx := -1
	for i, r := range rings {
		d := DistanceToPolygonEdges(x, y, r.Points)
		if d <= bestDist {
			bestDist = d
			bestIdx = i
		}
	}
	if bestIdx >= 0 {
		return []Ring{rings[bestIdx]}
	}
	return nil
}

// PickRoomForPoint 根据坐标选取最佳房间哈希；当点落在两个房间共享墙上时，
// 优先按 itemName / hintName 匹配房间名称，否则优先选择质心更近的房间。
func PickRoomForPoint(x, y float64, rings []Ring, roomNames map[string]string, hintName string, edgeTol float64) (string, bool) {
	hits := FindRoomsForPoint(x, y, rings, edgeTol)
	if len(hits) == 0 {
		return "", false
	}
	if len(hits) == 1 {
		return hits[0].Hash, true
	}
	hint := strings.TrimSpace(hintName)
	if hint != "" && len(roomNames) > 0 {
		for _, r := range hits {
			rn := strings.TrimSpace(roomNames[r.Hash])
			if rn != "" && (rn == hint || strings.Contains(hint, rn)) {
				return r.Hash, true
			}
		}
	}
	bestHash := hits[0].Hash
	bestDist := math.Inf(1)
	for _, r := range hits {
		cx, cy := RingCentroid(r.Points)
		d := math.Hypot(x-cx, y-cy)
		if d < bestDist {
			bestDist = d
			bestHash = r.Hash
		}
	}
	return bestHash, true
}

// OpeningSegment 描述一扇门或窗在平面上的中点与类型，用于房间用途推断。
type OpeningSegment struct {
	Kind string // "door" | "window"
	X, Y float64
	// Width 开口宽度（厘米）
	Width float64
}

// InferredRoom 是基于几何、门窗和连通性自动推断出的房间用途与名称。
type InferredRoom struct {
	Hash            string  `json:"hash"`
	Name            string  `json:"name"`
	Kind            string  `json:"kind"`
	AreaM2          float64 `json:"areaM2"`
	CenterX         float64 `json:"centerX"`
	CenterY         float64 `json:"centerY"`
	Doors           int     `json:"doors"`
	Windows         int     `json:"windows"`
	ExteriorDoors   int     `json:"exteriorDoors"`
	ExteriorWindows int     `json:"exteriorWindows"`
	Reason          string  `json:"reason"`
}

// InferRooms 基于房间面积、长宽比、外墙门窗与房间连通度，推断各房间用途与默认名称。
// 纯几何确定性推导，不依赖图片文字或文件名。
func InferRooms(rings []Ring, openings []OpeningSegment) []InferredRoom {
	if len(rings) == 0 {
		return nil
	}

	type roomFeat struct {
		idx         int
		ring        Ring
		cx, cy      float64
		width       float64
		height      float64
		aspect      float64
		doors       int
		windows     int
		extDoors    int
		extWindows  int
		windowWidth float64
		neighbors   map[int]bool
		assigned    bool
		kind        string
		name        string
		reason      string
	}

	feats := make([]roomFeat, len(rings))
	for i, r := range rings {
		cx, cy := RingCentroid(r.Points)
		minX, minY, maxX, maxY := RingBounds(r.Points)
		w, h := maxX-minX, maxY-minY
		aspect := 1.0
		if w > 1 && h > 1 {
			aspect = math.Max(w/h, h/w)
		}
		feats[i] = roomFeat{
			idx:       i,
			ring:      r,
			cx:        math.Round(cx*10) / 10,
			cy:        math.Round(cy*10) / 10,
			width:     w,
			height:    h,
			aspect:    aspect,
			neighbors: make(map[int]bool),
		}
	}

	// 将每个门/窗关联到它所贴靠的房间（距多边形边界 <= 12 cm）。
	// 贴靠 1 个房间 = 外墙门/窗；贴靠 >=2 个房间 = 内墙门/窗（同时建立房间邻接关系）。
	for _, op := range openings {
		var adj []int
		for i, f := range feats {
			if DistanceToPolygonEdges(op.X, op.Y, f.ring.Points) <= 12 {
				adj = append(adj, i)
			}
		}
		isExterior := len(adj) == 1
		for _, idx := range adj {
			if op.Kind == "door" {
				feats[idx].doors++
				if isExterior {
					feats[idx].extDoors++
				}
			} else if op.Kind == "window" {
				feats[idx].windows++
				feats[idx].windowWidth += op.Width
				if isExterior {
					feats[idx].extWindows++
				}
			}
		}
		if op.Kind == "door" && len(adj) >= 2 {
			for a := 0; a < len(adj); a++ {
				for b := a + 1; b < len(adj); b++ {
					feats[adj[a]].neighbors[adj[b]] = true
					feats[adj[b]].neighbors[adj[a]] = true
				}
			}
		}
	}

	// 1. 客厅：优先选择有入户门（外墙门）且连通房间最多、面积最大的房间；
	//    若无外墙门，则选择面积最大且连通度最高的房间。
	livingIdx := 0
	bestLivingScore := -1e9
	for i := range feats {
		f := &feats[i]
		score := f.ring.AreaM2*2.0 + float64(len(f.neighbors))*8.0 + float64(f.extDoors)*25.0
		if f.aspect > 2.8 && f.ring.AreaM2 < 9 {
			score -= 30 // 窄长小空间更可能是阳台或走廊
		}
		if score > bestLivingScore {
			bestLivingScore = score
			livingIdx = i
		}
	}
	feats[livingIdx].assigned = true
	feats[livingIdx].kind = "living"
	feats[livingIdx].name = "客厅"
	if feats[livingIdx].extDoors > 0 {
		feats[livingIdx].reason = "含入户门且连通度最高"
	} else {
		feats[livingIdx].reason = "面积与连通度最高"
	}

	// 2. 阳台：未分配房间中，面积 <= 8.5 ㎡ 且有外窗，同时满足狭长（长宽比 >= 1.75 且短边 <= 190 cm）或带超宽全景外窗（>= 200 cm 且面积 <= 7.5 ㎡）
	balconyCount := 0
	for i := range feats {
		f := &feats[i]
		if f.assigned {
			continue
		}
		shortSide := math.Min(f.width, f.height)
		if f.ring.AreaM2 <= 8.5 && f.extWindows > 0 && ((f.aspect >= 1.75 && shortSide <= 190) || (f.ring.AreaM2 <= 7.5 && f.windowWidth >= 200)) {
			balconyCount++
			f.assigned = true
			f.kind = "balcony"
			if balconyCount == 1 {
				f.name = "阳台"
			} else {
				f.name = fmt.Sprintf("阳台 %d", balconyCount)
			}
			f.reason = "窄长且带大面外窗"
		}
	}

	// 3. 走廊：未分配房间中，狭长（aspect >= 2.6）、无外窗且连通 >= 2 个房间
	hallCount := 0
	for i := range feats {
		f := &feats[i]
		if f.assigned {
			continue
		}
		if f.aspect >= 2.6 && f.extWindows == 0 && len(f.neighbors) >= 2 {
			hallCount++
			f.assigned = true
			f.kind = "hallway"
			if hallCount == 1 {
				f.name = "走廊"
			} else {
				f.name = fmt.Sprintf("走廊 %d", hallCount)
			}
			f.reason = "狭长无窗且连接多房间"
		}
	}

	// 4. 收集剩余未分配房间，按面积升序，区分小功能间（卫生间/厨房）和居住/工作房间（主卧/次卧/书房）
	var rem []int
	for i := range feats {
		if !feats[i].assigned {
			rem = append(rem, i)
		}
	}
	sort.Slice(rem, func(a, b int) bool {
		if feats[rem[a]].ring.AreaM2 != feats[rem[b]].ring.AreaM2 {
			return feats[rem[a]].ring.AreaM2 < feats[rem[b]].ring.AreaM2
		}
		return feats[rem[a]].ring.Hash < feats[rem[b]].ring.Hash
	})

	// 4a. 小房间（<= 6.5 ㎡）：按窗宽与是否无窗分配卫生间与厨房
	var smalls []int
	var mediums []int
	for _, idx := range rem {
		if feats[idx].ring.AreaM2 <= 6.8 {
			smalls = append(smalls, idx)
		} else {
			mediums = append(mediums, idx)
		}
	}

	bathCount := 0
	kitchenCount := 0
	if len(smalls) >= 2 {
		// 两个及以上小房间：窗更小/无窗/偏上的优先卫生间，窗更大或更靠近客厅的优先厨房
		sort.Slice(smalls, func(a, b int) bool {
			fa, fb := feats[smalls[a]], feats[smalls[b]]
			if fa.windowWidth != fb.windowWidth {
				return fa.windowWidth < fb.windowWidth
			}
			if fa.ring.AreaM2 != fb.ring.AreaM2 {
				return fa.ring.AreaM2 < fb.ring.AreaM2
			}
			return fa.cy < fb.cy
		})
		for k, idx := range smalls {
			f := &feats[idx]
			f.assigned = true
			if k == 0 {
				bathCount++
				f.kind = "bathroom"
				f.name = "卫生间"
				f.reason = "紧凑功能间（小窗/无窗）"
			} else if kitchenCount == 0 {
				kitchenCount++
				f.kind = "kitchen"
				f.name = "厨房"
				f.reason = "紧凑功能间（带窗）"
			} else {
				bathCount++
				f.kind = "bathroom"
				f.name = fmt.Sprintf("卫生间 %d", bathCount)
				f.reason = "紧凑功能间"
			}
		}
	} else if len(smalls) == 1 {
		f := &feats[smalls[0]]
		f.assigned = true
		if f.extWindows == 0 || f.windowWidth <= 110 {
			bathCount++
			f.kind = "bathroom"
			f.name = "卫生间"
			f.reason = "紧凑功能间"
		} else {
			kitchenCount++
			f.kind = "kitchen"
			f.name = "厨房"
			f.reason = "紧凑功能间（带窗）"
		}
	}

	// 4b. 中大房间（> 6.8 ㎡）：按面积降序分配主卧、书房/次卧
	sort.Slice(mediums, func(a, b int) bool {
		if feats[mediums[a]].ring.AreaM2 != feats[mediums[b]].ring.AreaM2 {
			return feats[mediums[a]].ring.AreaM2 > feats[mediums[b]].ring.AreaM2
		}
		return feats[mediums[a]].ring.Hash < feats[mediums[b]].ring.Hash
	})
	bedroomCount := 0
	studyCount := 0
	for k, idx := range mediums {
		f := &feats[idx]
		f.assigned = true
		switch {
		case bedroomCount == 0:
			bedroomCount++
			f.kind = "bedroom"
			f.name = "主卧"
			f.reason = "最大独立卧室空间"
		case k == len(mediums)-1 && f.ring.AreaM2 <= 10.5 && studyCount == 0:
			studyCount++
			f.kind = "study"
			f.name = "书房"
			f.reason = "中等独立房间（适合书房）"
		default:
			bedroomCount++
			f.kind = "bedroom"
			if bedroomCount == 2 {
				f.name = "次卧"
			} else {
				f.name = fmt.Sprintf("卧室 %d", bedroomCount)
			}
			f.reason = "独立卧室空间"
		}
	}

	out := make([]InferredRoom, len(feats))
	for i, f := range feats {
		out[i] = InferredRoom{
			Hash:            f.ring.Hash,
			Name:            f.name,
			Kind:            f.kind,
			AreaM2:          f.ring.AreaM2,
			CenterX:         f.cx,
			CenterY:         f.cy,
			Doors:           f.doors,
			Windows:         f.windows,
			ExteriorDoors:   f.extDoors,
			ExteriorWindows: f.extWindows,
			Reason:          f.reason,
		}
	}
	return out
}
