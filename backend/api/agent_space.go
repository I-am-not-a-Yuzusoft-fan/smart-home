package api

import (
	"fmt"
	"math"
	"slices"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
	"github.com/google/uuid"
)

// Only geometry and the minimum catalogue fields needed to place an object.
// The plan revision guard keeps a concurrent edit from invalidating the check.
type placementScene struct {
	layout                   agentLayout
	items                    []furnitureMove
	walls, doors, footprints []footprint
}

func (a *agentRequest) placementScene() (*placementScene, error) {
	l := agentLayout{known: map[string]roomHint{}}
	if err := l.existing(a); err != nil {
		return nil, err
	}
	rows, err := a.tx.Query(a.ctx, `SELECT i.id,i.name,i.type_key,i.x,i.y,i.rotation,t.mount,t.default_width,t.default_depth
 FROM item i JOIN item_type t ON t.key=i.type_key WHERE i.household_id=$1 ORDER BY i.id LIMIT 501`, a.home)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var items []furnitureMove
	for rows.Next() {
		var m furnitureMove
		if err = rows.Scan(&m.ID, &m.Name, &m.TypeKey, &m.FromX, &m.FromY, &m.Rotation, &m.box.Mount, &m.box.Width, &m.box.Depth); err != nil {
			return nil, err
		}
		m.TypeKey = store.PublicTypeKey(a.ctx, m.TypeKey)
		m.box.Name, m.box.X, m.box.Y, m.box.RotDeg = m.Name, m.FromX, m.FromY, m.Rotation
		items = append(items, m)
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	if len(items) > 500 {
		return nil, agentInvalid("当前物品超过 500 件，请在编辑器中摆放。")
	}
	doors, err := a.tx.Query(a.ctx, `SELECT o.wall_id,o."offset",o.width FROM opening o JOIN wall w ON w.id=o.wall_id
 WHERE w.household_id=$1 AND o.kind='door' ORDER BY o.id LIMIT 321`, a.home)
	if err != nil {
		return nil, err
	}
	defer doors.Close()
	var openings []PlanOpening
	for doors.Next() {
		o := PlanOpening{Kind: "door"}
		if err = doors.Scan(&o.WallID, &o.Offset, &o.Width); err != nil {
			return nil, err
		}
		openings = append(openings, o)
	}
	if err = doors.Err(); err != nil {
		return nil, err
	}
	if len(openings) > 320 {
		return nil, agentInvalid("门洞数量较多，请在编辑器中摆放。")
	}
	return newPlacementScene(l, items, openings), nil
}

// Oriented rectangles. A rotated desk should neither cut through a wall nor
// block the open corners of its axis-aligned bounding box.
type footprint struct{ x, y, hw, hd, c, s float64 }

func footprintOf(b placedBox) footprint {
	s, c := math.Sincos(b.RotDeg * math.Pi / 180)
	return footprint{b.X, b.Y, b.Width / 2, b.Depth / 2, c, s}
}
func (a footprint) separated(b footprint) bool {
	dx, dy := b.x-a.x, b.y-a.y
	c, s := math.Abs(a.c*b.c+a.s*b.s), math.Abs(a.c*b.s-a.s*b.c)
	return math.Abs(dx*a.c+dy*a.s)+.001 >= a.hw+b.hw*c+b.hd*s ||
		math.Abs(dy*a.c-dx*a.s)+.001 >= a.hd+b.hw*s+b.hd*c
}
func (a footprint) overlaps(b footprint) bool { return !a.separated(b) && !b.separated(a) }

// Same passage as doorClearanceOBB in the editor, on both sides.
func doorPassage(ax, ay, c, s, offset, width float64) footprint {
	t := offset + width/2
	return footprint{ax + c*t, ay + s*t, max(40, width-6) / 2, max(90, min(130, width*1.15)) / 2, c, s}
}

func newPlacementScene(l agentLayout, items []furnitureMove, openings []PlanOpening) *placementScene {
	p := &placementScene{layout: l, items: items}
	for _, i := range items {
		p.footprints = append(p.footprints, footprintOf(i.box))
	}
	for _, w := range l.lines {
		dx, dy := w.BX-w.AX, w.BY-w.AY
		length := math.Hypot(dx, dy)
		if length < .01 {
			continue
		}
		c, s := dx/length, dy/length
		p.walls = append(p.walls, footprint{(w.AX + w.BX) / 2, (w.AY + w.BY) / 2, length / 2, w.Thickness / 2, c, s})
		for _, o := range openings {
			if o.WallID != w.ID || o.Kind != "door" {
				continue
			}
			p.doors = append(p.doors, doorPassage(w.AX, w.AY, c, s, o.Offset, o.Width))
		}
	}
	return p
}

func (p *placementScene) item(id uuid.UUID) (furnitureMove, bool) {
	for _, m := range p.items {
		if m.ID == id {
			return m, true
		}
	}
	return furnitureMove{}, false
}

func (p *placementScene) room(hash string, x, y float64) (control.Ring, bool) {
	for _, r := range p.layout.result.Rings {
		if hash != "" {
			if r.Hash == hash {
				return r, true
			}
		} else if _, _, d := nearestRing(x, y, r); d == 0 && !touchesEdge(x, y, r) {
			return r, true
		}
	}
	return control.Ring{}, false
}

// skip holds members of the same moving group. Test the group against the
// fixed scene, never against stale copies of its own members.
func (p *placementScene) blocker(m furnitureMove, x, y float64, skip map[uuid.UUID]bool) string {
	return p.checkFootprint(m, x, y, skip, false)
}

// A floor request must not inherit the stacking exception from any table.
func (p *placementScene) checkFootprint(m furnitureMove, x, y float64, skip map[uuid.UUID]bool, onFloor bool) string {
	b := footprintOf(m.box)
	b.x, b.y = x, y
	if x < 0 || y < 0 || x > maxCoordinate || y > maxCoordinate {
		return "超出画布范围"
	}
	for _, w := range p.walls {
		if b.overlaps(w) {
			return "会与墙体相交"
		}
	}
	if m.box.Mount == "floor" {
		for _, d := range p.doors {
			if b.overlaps(d) {
				return "会挡住门口的通道"
			}
		}
	}
	m.FromX, m.FromY = x, y
	for j, o := range p.items {
		if o.ID == m.ID || skip[o.ID] || o.box.Mount != m.box.Mount || !b.overlaps(p.footprints[j]) {
			continue
		}
		// A lamp may stand on the desk, but an appliance of the same size cannot.
		if (!onFloor && carries(o, m)) || carries(m, o) {
			continue
		}
		return "会与「" + o.Name + "」重叠"
	}
	return ""
}

func spaceFailure(m furnitureMove, room, reason string) string {
	if room == "" {
		room = "目标房间"
	}
	return fmt.Sprintf("「%s」的尺寸是 %.0f × %.0f 厘米。在「%s」%s。", m.Name, m.box.Width, m.box.Depth, room, reason)
}

func validRelation(r string) bool {
	switch r {
	case "", "beside", "center", "left", "right", "above", "below", "topLeft", "topRight", "bottomLeft", "bottomRight":
		return true
	}
	return false
}

// Candidate ordering is deterministic across preview and commit. Sample
// the room as well as exact edge/anchor positions. The bound never grows
// with the map resolution. A blocked corner must stay a blocked corner.
func (p *placementScene) findSpace(r control.Ring, m furnitureMove, anchor *furnitureMove, in moveRequest) (float64, float64, bool) {
	relation, againstWall := in.Relation, in.AgainstWall
	if !validRelation(relation) || len(r.Points) < 3 {
		return 0, 0, false
	}
	left, top, right, bottom := r.Points[0].X, r.Points[0].Y, r.Points[0].X, r.Points[0].Y
	for _, v := range r.Points[1:] {
		left, top, right, bottom = min(left, v.X), min(top, v.Y), max(right, v.X), max(bottom, v.Y)
	}
	a, b, c, d := itemAABB(m.box)
	hw, hd := (c-a)/2, (d-b)/2
	left, top, right, bottom = left+hw, top+hd, right-hw, bottom-hd
	if left > right || top > bottom {
		return 0, 0, false
	}
	// An existing lamp can slide along its desk without jumping to the floor.
	if !in.OnFloor && anchor != nil && carries(*anchor, m) && !againstWall && (relation == "left" || relation == "right") {
		x, y := anchor.FromX, anchor.FromY
		ax, _, bx, _ := itemAABB(anchor.box)
		delta := max(0, (bx-ax)/4-hw/2)
		if relation == "left" {
			delta = -delta
		}
		candidate := m
		candidate.FromX, candidate.FromY = x+delta, y
		if carries(*anchor, candidate) && p.blocker(m, x+delta, y, nil) == "" {
			return x + delta, y, true
		}
	}
	// Include the actual thicknesses as well as interior samples.
	axis := func(lo, hi float64) []float64 {
		v := make([]float64, 0, 32)
		for j := 0; j <= 16; j++ {
			v = append(v, lo+(hi-lo)*float64(j)/16)
		}
		for _, w := range p.walls {
			gap := w.hd + 2
			if !slices.Contains(v, lo+gap) {
				v = append(v, lo+gap, hi-gap)
			}
			if len(v) >= 27 {
				break
			}
		}
		return v
	}
	xs, ys := axis(left, right), axis(top, bottom)
	tx, ty := (left+right)/2, (top+bottom)/2
	minX, maxX, minY, maxY := left, right, top, bottom
	if anchor != nil {
		x1, y1, x2, y2 := itemAABB(anchor.box)
		lx, rx, uy, by := x1-hw-6, x2+hw+6, y1-hd-6, y2+hd+6
		tx, ty = anchor.FromX, anchor.FromY
		xs = append(xs, lx, rx, tx)
		ys = append(ys, uy, by, ty)
		switch relation {
		case "left":
			tx, maxX = lx, x1-hw
		case "right":
			tx, minX = rx, x2+hw
		case "above":
			ty, maxY = uy, y1-hd
		case "below":
			ty, minY = by, y2+hd
		case "beside", "": // All four sides may be used.
		default:
			return 0, 0, false
		}
		// If the requested side is packed, don't move to the opposite end.
		minX, maxX = max(minX, lx-130), min(maxX, rx+130)
		minY, maxY = max(minY, uy-130), min(maxY, by+130)
	} else {
		switch relation {
		case "left":
			tx, maxX = left, left+(right-left)/3
		case "right":
			tx, minX = right, right-(right-left)/3
		case "above":
			ty, maxY = top, top+(bottom-top)/3
		case "below":
			ty, minY = bottom, bottom-(bottom-top)/3
		case "topLeft", "topRight", "bottomLeft", "bottomRight":
			if relation == "topLeft" || relation == "bottomLeft" {
				tx, maxX = left, left+20
			} else {
				tx, minX = right, right-20
			}
			if relation == "topLeft" || relation == "topRight" {
				ty, maxY = top, top+20
			} else {
				ty, minY = bottom, bottom-20
			}
			againstWall = true
		case "beside":
			return 0, 0, false
		}
	}
	type spot struct{ x, y, score float64 }
	spots := make([]spot, 0, len(xs)*len(ys))
	for _, x := range xs {
		if x < minX || x > maxX {
			continue
		}
		for _, y := range ys {
			if y < minY || y > maxY {
				continue
			}
			spots = append(spots, spot{x, y, math.Hypot(x-tx, y-ty)})
		}
	}
	slices.SortStableFunc(spots, func(a, b spot) int {
		if a.score < b.score {
			return -1
		}
		if a.score > b.score {
			return 1
		}
		return 0
	})
	for _, v := range spots {
		if _, _, dist := nearestRing(v.x, v.y, r); dist > 0 || p.checkFootprint(m, v.x, v.y, nil, in.OnFloor) != "" {
			continue
		}
		if againstWall {
			expanded := footprintOf(m.box)
			expanded.x, expanded.y = v.x, v.y
			expanded.hw += 10
			expanded.hd += 10
			if !slices.ContainsFunc(p.walls, expanded.overlaps) {
				continue
			}
		}
		return v.x, v.y, true
	}
	return 0, 0, false
}
