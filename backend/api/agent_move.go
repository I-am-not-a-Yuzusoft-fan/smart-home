package api

import (
	"errors"
	"math"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
	"github.com/google/uuid"
)

type moveRequest struct {
	ItemID      uuid.UUID  `json:"itemId"`
	DX          float64    `json:"dx"`
	DY          float64    `json:"dy"`
	OntoID      *uuid.UUID `json:"ontoId,omitempty"`
	NearID      *uuid.UUID `json:"nearId,omitempty"`
	RoomHash    string     `json:"roomHash,omitempty"`
	Relation    string     `json:"relation,omitempty"`
	AgainstWall bool       `json:"againstWall,omitempty"`
	OnFloor     bool       `json:"onFloor,omitempty"`
}

func (in moveRequest) valid() bool {
	if in.ItemID == uuid.Nil || !validRelation(in.Relation) || len(in.RoomHash) > 128 {
		return false
	}
	if in.OntoID != nil {
		return !in.OnFloor && *in.OntoID != in.ItemID && in.NearID == nil && in.RoomHash == "" && in.Relation == "" && !in.AgainstWall && in.DX == 0 && in.DY == 0
	}
	if in.NearID != nil || in.RoomHash != "" || in.Relation != "" || in.AgainstWall {
		return in.DX == 0 && in.DY == 0 && (in.NearID == nil || *in.NearID != in.ItemID) && (in.NearID != nil || in.Relation != "beside")
	}
	return !in.OnFloor && math.Abs(in.DX) <= 5000 && math.Abs(in.DY) <= 5000 && math.Hypot(in.DX, in.DY) >= .1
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

// The four lamp models and two freestanding sensors may sit on a table.
// Do not infer suitability from footprint size or the displayed name.
func tabletop(key string) bool {
	switch key {
	case "lamp", "desk_lamp", "mijia_desk_lamp", "homekit_desk_lamp", "mijia_sensor_th", "mijia_sensor_lux":
		return true
	}
	return false
}

// Match the rotated-footprint test used for tabletop elevation in the 3D
// editor. Preserve offsets for lamps placed off-centre by hand or import.
func carries(base, lamp furnitureMove) bool {
	if !surface(base.TypeKey) || !tabletop(lamp.TypeKey) || base.box.Mount != "floor" || lamp.box.Mount != "floor" {
		return false
	}
	sin, cos := math.Sincos(base.Rotation * math.Pi / 180)
	dx, dy := lamp.FromX-base.FromX, lamp.FromY-base.FromY
	return math.Abs(dx*cos+dy*sin) <= base.box.Width/2 && math.Abs(dy*cos-dx*sin) <= base.box.Depth/2
}
func surface(key string) bool { return key == "table" || key == "desk" }

// Recompute both sides of the move under the same household revision lock.
// Only positions and derived room assignments may change, never device state.
func (a *agentRequest) move(plan agentPlan, in moveRequest, token uuid.UUID, apply bool) (any, error) {
	if !a.tools.Import || !a.tools.Inventory || !a.tools.Trace || a.account.Role != "admin" {
		return nil, agentDenied()
	}
	if plan.Automatic || plan.Append || plan.PreviewOnly || len(plan.Items)+len(plan.Rooms)+len(plan.Walls) != 0 ||
		!in.valid() {
		return nil, agentInvalid("请指定一件物品，以及一个房间、相对位置、桌面或位移。")
	}
	if apply && (token == uuid.Nil || pageKey(a.req) == "") {
		return nil, agentStale()
	}
	revision, err := a.checkPlan(plan.Version, true)
	if err != nil {
		return nil, err
	}
	scene, err := a.placementScene()
	if err != nil {
		return nil, err
	}
	target, ok := scene.item(in.ItemID)
	if !ok {
		return nil, agentMissing()
	}
	if target.box.Mount == "wall" {
		return nil, agentInvalid("挂墙物品请在编辑器中沿墙移动。")
	}
	if in.OntoID != nil {
		base, found := scene.item(*in.OntoID)
		if !found {
			return nil, agentMissing()
		}
		if !surface(base.TypeKey) || base.box.Mount != "floor" {
			return nil, agentInvalid("「" + base.Name + "」不是可用桌面。要把「" + target.Name + "」放在哪张茶几或书桌上？")
		}
		if !tabletop(target.TypeKey) || target.box.Mount != "floor" {
			return nil, agentInvalid("「" + target.Name + "」无法放在「" + base.Name + "」上。桌面可放台灯、桌面温湿度计或照度计，也可以选择桌旁。")
		}
		if carries(base, target) {
			if apply {
				return nil, agentStale()
			}
			return map[string]any{"unchanged": "「" + target.Name + "」已在「" + base.Name + "」上，保留了原来的摆放位置。"}, nil
		}
		in.DX, in.DY = base.FromX-target.FromX, base.FromY-target.FromY
	} else if in.DX == 0 && in.DY == 0 {
		x, y, err := scene.landing(target, in)
		if err != nil {
			return nil, err
		}
		in.DX, in.DY = x-target.FromX, y-target.FromY
	}
	if math.Hypot(in.DX, in.DY) < 0.1 {
		if apply {
			return nil, agentStale()
		}
		return map[string]any{"unchanged": "「" + target.Name + "」已经在这个位置。"}, nil
	}
	group := map[uuid.UUID]bool{target.ID: true}
	for _, m := range scene.items {
		if carries(target, m) {
			group[m.ID] = true
		}
	}
	var moves []furnitureMove
	for _, m := range scene.items {
		if !group[m.ID] {
			continue
		}
		m.X, m.Y = m.FromX+in.DX, m.FromY+in.DY
		r, found := scene.room("", m.X, m.Y)
		if !found {
			return nil, agentInvalid("「" + m.Name + "」的落点在封闭房间外，原位置已保留。")
		}
		m.RoomHash, m.RoomName = r.Hash, scene.layout.known[r.Hash].Name
		if why := scene.blocker(m, m.X, m.Y, group); why != "" {
			return nil, agentInvalid(spaceFailure(m, m.RoomName, why))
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

func (scene *placementScene) landing(target furnitureMove, in moveRequest) (float64, float64, error) {
	if in.OnFloor && target.box.Mount != "floor" {
		return 0, 0, agentInvalid("「" + target.Name + "」不能落地摆放，请核对安装方式。")
	}
	var anchor *furnitureMove
	x, y := target.FromX, target.FromY
	if in.NearID != nil {
		base, found := scene.item(*in.NearID)
		if !found {
			return 0, 0, agentMissing()
		}
		anchor = &base
		x, y = base.FromX, base.FromY
	}
	r, found := scene.room(in.RoomHash, x, y)
	if !found {
		return 0, 0, agentInvalid("没有找到对应的封闭房间。请指定画布上现有的房间。")
	}
	if anchor != nil {
		if _, _, dist := nearestRing(x, y, r); dist != 0 {
			return 0, 0, agentInvalid("「" + anchor.Name + "」不在指定房间中。")
		}
	}
	x, y, ok := scene.findSpace(r, target, anchor, in)
	if !ok {
		where := "指定位置"
		if anchor != nil {
			side := map[string]string{"left": "左侧", "right": "右侧", "above": "上方", "below": "下方"}[in.Relation]
			if side == "" {
				side = "旁边"
			}
			where = "「" + anchor.Name + "」" + side
		}
		if in.OnFloor {
			where += "的地面"
		}
		return 0, 0, agentInvalid(spaceFailure(target, scene.layout.known[r.Hash].Name, "的"+where+"没有找到能避开家具、墙体和门口的空位"))
	}
	return x, y, nil
}
