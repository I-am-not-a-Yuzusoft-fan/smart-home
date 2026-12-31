package api

import (
	"errors"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
	"github.com/google/uuid"
	"math"
)

type moveRequest struct {
	ItemID uuid.UUID  `json:"itemId"`
	DX     float64    `json:"dx"`
	DY     float64    `json:"dy"`
	OntoID *uuid.UUID `json:"ontoId,omitempty"`
}

type furnitureMove struct {
	ID       uuid.UUID `json:"id"`
	Name     string    `json:"name"`
	TypeKey  string    `json:"typeKey"`
	FromX    float64   `json:"fromX"`
	FromY    float64   `json:"fromY"`
	X        float64   `json:"x"`
	Y        float64   `json:"y"`
	Rotation float64   `json:"rotation"`
	RoomHash string    `json:"roomHash"`
	RoomName string    `json:"roomName"`
	box      placedBox
}

func tabletop(key string) bool { return key == "lamp" || key == "desk_lamp" }
func surface(key string) bool  { return key == "table" || key == "desk" }

// Recompute both sides of the move under the same household revision lock.
// Only positions and derived room assignments may change, never device state.
func (a *agentRequest) move(plan agentPlan, in moveRequest, token uuid.UUID, apply bool) (any, error) {
	if !a.tools.Import || !a.tools.Inventory || !a.tools.Trace || a.account.Role != "admin" {
		return nil, agentDenied()
	}
	if plan.Automatic || plan.Append || plan.PreviewOnly || len(plan.Items)+len(plan.Rooms)+len(plan.Walls) != 0 ||
		in.ItemID == uuid.Nil || math.Abs(in.DX) > 5000 || math.Abs(in.DY) > 5000 ||
		(in.OntoID != nil) != (in.DX == 0 && in.DY == 0) {
		return nil, agentInvalid("请指定一件物品和有效的移动距离或目标桌面。")
	}
	if apply && (token == uuid.Nil || pageKey(a.req) == "") {
		return nil, agentStale()
	}
	revision, err := a.checkPlan(plan.Version, true)
	if err != nil {
		return nil, err
	}
	layout := agentLayout{known: map[string]roomHint{}}
	if err = layout.existing(a); err != nil {
		return nil, err
	}
	rows, err := a.tx.Query(a.ctx, `SELECT i.id,i.name,i.type_key,i.x,i.y,i.rotation,t.mount,t.default_width,t.default_depth
		FROM item i JOIN item_type t ON t.key=i.type_key WHERE i.household_id=$1 ORDER BY i.id LIMIT 501`, a.home)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var items []furnitureMove
	var target, base furnitureMove
	for rows.Next() {
		var m furnitureMove
		if err = rows.Scan(&m.ID, &m.Name, &m.TypeKey, &m.FromX, &m.FromY, &m.Rotation, &m.box.Mount, &m.box.Width, &m.box.Depth); err != nil {
			return nil, err
		}
		m.TypeKey = store.PublicTypeKey(a.ctx, m.TypeKey)
		m.box.Name, m.box.X, m.box.Y, m.box.RotDeg = m.Name, m.FromX, m.FromY, m.Rotation
		if in.ItemID == m.ID {
			target = m
		}
		if in.OntoID != nil && *in.OntoID == m.ID {
			base = m
		}
		items = append(items, m)
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	if len(items) > 500 {
		return nil, agentInvalid("当前物品过多，请在编辑器中移动。")
	}
	if target.ID == uuid.Nil {
		return nil, agentMissing()
	}
	if target.box.Mount == "wall" {
		return nil, agentInvalid("挂墙物品请在编辑器中沿墙移动。")
	}
	if in.OntoID != nil {
		if !surface(base.TypeKey) || !tabletop(target.TypeKey) {
			return nil, agentInvalid("仅支持将台灯移到当前家庭的茶几或书桌上。")
		}
		in.DX, in.DY = base.FromX-target.FromX, base.FromY-target.FromY
	}
	if math.Hypot(in.DX, in.DY) < 0.1 {
		return nil, agentInvalid("物品已在此处。")
	}
	var moves []furnitureMove
	for _, m := range items {
		if m.ID != target.ID && !(surface(target.TypeKey) && tabletop(m.TypeKey) && m.FromX == target.FromX && m.FromY == target.FromY) {
			continue
		}
		m.X, m.Y = m.FromX+in.DX, m.FromY+in.DY
		m.box.X, m.box.Y = m.X, m.Y
		x1, y1, x2, y2 := itemAABB(m.box)
		for _, ring := range layout.result.Rings {
			_, _, distance := nearestRing(m.X, m.Y, ring)
			if distance == 0 && !touchesEdge(m.X, m.Y, ring) {
				m.RoomHash = ring.Hash
				m.RoomName = layout.known[ring.Hash].Name
				break
			}
		}
		if m.RoomHash == "" {
			return nil, agentInvalid("目标位置不在房间内，请缩短距离。")
		}
		for _, wall := range layout.lines {
			if segmentHitsBox(wall.AX, wall.AY, wall.BX, wall.BY, x1, y1, x2, y2) {
				return nil, agentInvalid("目标位置与墙体相交，请调整距离。")
			}
		}
		for _, other := range items {
			if other.ID != m.ID && other.ID != target.ID && detectFloorOverlap(m.box, other.box) {
				return nil, agentInvalid("目标位置与「" + other.Name + "」重叠，请换一个位置。")
			}
		}
		moves = append(moves, m)
	}
	if apply {
		if err = store.ClaimCheckedLayout(a.ctx, a.tx); err != nil {
			if errors.Is(err, store.ErrLayoutChanged) {
				return nil, agentStale()
			}
			return nil, err
		}
	}
	ticket, err := a.approve("move", []any{plan.Version, revision, in, moves}, token)
	if err != nil {
		return nil, err
	}
	if !apply {
		return map[string]any{"token": ticket.Token, "expires": ticket.Expires, "moves": moves}, nil
	}
	for _, m := range moves {
		tag, err := a.tx.Exec(a.ctx, `UPDATE item SET x=$1,y=$2,room_hash=$3 WHERE id=$4 AND household_id=$5 AND x=$6 AND y=$7 AND wall_id IS NULL`, m.X, m.Y, m.RoomHash, m.ID, a.home, m.FromX, m.FromY)
		if err != nil {
			return nil, err
		}
		if tag.RowsAffected() != 1 {
			return nil, agentStale()
		}
	}
	return map[string]any{"moved": len(moves)}, nil
}

// Clip the wall segment against the interior of the footprint (edge contact is OK).
func segmentHitsBox(ax, ay, bx, by, x1, y1, x2, y2 float64) bool {
	lo, hi := 0., 1.
	for _, axis := range [][4]float64{{ax, bx - ax, x1 + 0.01, x2 - 0.01}, {ay, by - ay, y1 + 0.01, y2 - 0.01}} {
		start, delta := axis[0], axis[1]
		if delta == 0 {
			if start < axis[2] || start > axis[3] {
				return false
			}
			continue
		}
		p, q := (axis[2]-start)/delta, (axis[3]-start)/delta
		lo, hi = max(lo, min(p, q)), min(hi, max(p, q))
	}
	return lo <= hi
}
