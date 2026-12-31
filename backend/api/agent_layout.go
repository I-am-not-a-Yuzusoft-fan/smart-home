package api

import (
	"bytes"
	"cmp"
	"encoding/json"
	"fmt"
	"math"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type draftObject struct {
	Name     string  `json:"name"`
	Type     string  `json:"typeKey"`
	X        float64 `json:"x"`
	Y        float64 `json:"y"`
	Rotation float64 `json:"rotation"`
	Room     string  `json:"roomName,omitempty"`
	Hash     string  `json:"roomHash,omitempty"`
}

// Omitted or null positions must never turn into an object at the origin.
func (d *draftObject) UnmarshalJSON(raw []byte) error {
	type plain draftObject
	var in struct {
		plain
		X *float64 `json:"x"`
		Y *float64 `json:"y"`
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&in); err != nil {
		return err
	}
	if in.X == nil || in.Y == nil {
		return fmt.Errorf("missing object position")
	}
	*d = draftObject(in.plain)
	d.X, d.Y = *in.X, *in.Y
	return nil
}

type roomHint = agentRoom
type placement struct {
	draftObject
	Wall    *int     `json:"wall,omitempty"`
	Offset  *float64 `json:"offset,omitempty"`
	Fixed   bool     `json:"fixed"`
	Reason  string   `json:"reason,omitempty"`
	Catalog int      `json:"catalog"`
}
type layoutPreview struct {
	Names   []roomHint  `json:"names"`
	Objects []placement `json:"objects"`
}
type agentLayout struct {
	conflicts []string
	result    control.Result
	walls     []agentWall
	ids       []uuid.UUID
	lines     []PlanWall
	types     map[string]ItemType
	preview   layoutPreview
	known     map[string]roomHint
}

func validLabel(s string, limit int) bool {
	return s != "" && s == strings.TrimSpace(s) && utf8.RuneCountInString(s) <= limit && strings.IndexFunc(s, unicode.IsControl) < 0
}
func roomKind(name string) string {
	for _, p := range [][2]string{{"卧", "bedroom"}, {"儿童房", "bedroom"}, {"厨房", "kitchen"}, {"卫", "bathroom"}, {"浴", "bathroom"}, {"书房", "study"}, {"阳台", "balcony"}, {"过道", "hallway"}, {"走廊", "hallway"}} {
		if strings.Contains(name, p[0]) {
			return p[1]
		}
	}
	return "living"
}
func (a *agentRequest) prepareLayout(plan agentPlan) (*agentLayout, error) {
	l := &agentLayout{types: map[string]ItemType{}, known: map[string]roomHint{}}
	if (plan.Append || len(plan.Items) > 0 || len(plan.Rooms) > 0) && !a.tools.Import {
		return nil, agentDenied()
	}
	if (plan.Automatic || plan.Append) && (len(plan.Items) > 100 || len(plan.Rooms) > 64) {
		return nil, agentInvalid("一次最多导入 100 件物品、64 个房间。")
	}
	var err error
	if plan.Append {
		if len(plan.Walls) != 0 || len(plan.Items) == 0 || len(plan.Rooms) > 0 {
			return nil, agentInvalid("追加模式只接受物品。")
		}
		if err = l.existing(a); err != nil {
			return nil, err
		}
	} else {
		l.walls, l.result, err = validateAgentPlan(plan.Walls)
		if err != nil {
			return nil, err
		}
		for _, w := range l.walls {
			l.lines = append(l.lines, PlanWall{AX: float64(w.AX), AY: float64(w.AY), BX: float64(w.BX), BY: float64(w.BY)})
		}
	}
	// Keep the green channel's explicit renovation workflow. Automatic
	// recognition accepts imperfect source positions and repairs them first.
	if !plan.Automatic && !plan.Append {
		return l, l.renovation(a, plan)
	}
	if len(plan.Items)+len(plan.Rooms) == 0 {
		if a.tools.Import && plan.Automatic {
			_, _, cuts := buildPreviewPlanGeometry(l.walls)
			for _, rm := range control.InferRooms(l.result.Rings, cuts) {
				l.preview.Names = append(l.preview.Names, roomHint{rm.Hash, rm.Name, rm.Kind})
			}
		}
		return l, nil
	}
	rings := l.result.Rings
	slices.SortFunc(rings, func(a, b control.Ring) int { return cmp.Compare(a.Hash, b.Hash) })
	for _, r := range plan.Rooms {
		if _, duplicate := l.known[r.Hash]; duplicate || !validLabel(r.Hash, 64) || !validLabel(r.Name, 24) || !slices.Contains([]string{"living", "bedroom", "kitchen", "bathroom", "study", "hallway", "balcony"}, r.Kind) {
			return nil, agentInvalid("无效的房间名称或用途。")
		}
		for _, ring := range rings {
			if r.Hash == ring.Hash {
				l.known[r.Hash] = r
				l.preview.Names = append(l.preview.Names, r)
				break
			}
		}
	}
	names := map[string]bool{}
	var keys []string
	for _, i := range plan.Items {
		if requiresMijiaBinding(i.Type) {
			return nil, agentInvalid(identityRequiresScan)
		}
		if !validLabel(i.Name, 48) || !validLabel(i.Type, 64) || strings.Contains(i.Type, ":") || names[i.Name] || math.Abs(i.X) > 5500 || math.Abs(i.Y) > 5500 || math.Abs(i.Rotation) > 360 ||
			(i.Room != "" && !validLabel(i.Room, 24)) || len(i.Hash) > 64 {
			return nil, agentInvalid("请检查物品名称、类型、坐标和重名项。")
		}
		keys = append(keys, store.StoredTypeKey(a.ctx, i.Type))
		names[i.Name] = true
	}
	if plan.Append {
		var conflict bool
		list := make([]string, 0, len(names))
		for k := range names {
			list = append(list, k)
		}
		if err = a.tx.QueryRow(a.ctx, "SELECT EXISTS(SELECT 1 FROM item WHERE household_id=$1 AND name=ANY($2::text[]))", a.home, list).Scan(&conflict); err != nil {
			return nil, err
		}
		if conflict {
			return nil, agentInvalid("已有同名物品，请在 JSON 中改名或移除重复项。不会覆盖原设备。")
		}
	}
	rows, err := a.tx.Query(a.ctx, `SELECT key,kind,default_width,default_depth,mount,capabilities,capabilities_version,driver FROM item_type WHERE key=ANY($1::text[]) FOR SHARE`, keys)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var t ItemType
		if err = rows.Scan(&t.Key, &t.Kind, &t.DefaultWidth, &t.DefaultDepth, &t.Mount, &t.Capabilities, &t.CapabilitiesVersion, &t.Driver); err != nil {
			return nil, err
		}
		if t.requiresMijiaBinding() {
			return nil, agentInvalid(identityRequiresScan)
		}
		l.types[store.PublicTypeKey(a.ctx, t.Key)] = t
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	var occupied []placedBox
	for _, i := range plan.Items {
		t, ok := l.types[i.Type]
		if !ok {
			return nil, agentInvalid("未找到本家庭可用的类型 " + i.Type)
		}
		p, e := l.place(i, t)
		if e != nil {
			return nil, e
		}
		l.preview.Objects = append(l.preview.Objects, p)
		if t.Mount == "floor" {
			b := placedBox{Name: p.Name, Mount: t.Mount, X: p.X, Y: p.Y, Width: t.DefaultWidth, Depth: t.DefaultDepth, RotDeg: p.Rotation}
			for _, other := range occupied {
				if detectFloorOverlap(b, other) {
					l.conflicts = append(l.conflicts, fmt.Sprintf("「%s」与「%s」可能重叠", p.Name, other.Name))
					break
				}
			}
			occupied = append(occupied, b)
		}
	}
	// Use a unanimous source label only. Never carry a foreign room hash across homes.
	for n, r := range rings {
		if _, ok := l.known[r.Hash]; ok {
			continue
		}
		label := ""
		for _, p := range l.preview.Objects {
			if p.Hash != r.Hash || p.Room == "" {
				continue
			}
			if label != "" && label != p.Room {
				label = ""
				break
			}
			label = p.Room
		}
		if label == "" {
			label = fmt.Sprintf("房间 %d", n+1)
		}
		hint := roomHint{r.Hash, label, roomKind(label)}
		l.known[r.Hash] = hint
		l.preview.Names = append(l.preview.Names, hint)
	}
	for i, p := range l.preview.Objects {
		l.preview.Objects[i].Room = l.known[p.Hash].Name
	}
	return l, nil
}

// Append reads the actual wall IDs from this home under its layout lock.
// Clients cannot specify which existing wall or room a new object belongs to.
func (l *agentLayout) existing(a *agentRequest) error {
	rows, err := a.tx.Query(a.ctx, `SELECT w.id,x.x,x.y,y.x,y.y,w.arc_extent,w.thickness FROM wall w
 JOIN corner x ON x.id=w.a AND x.household_id=w.household_id JOIN corner y ON y.id=w.b AND y.household_id=w.household_id
 WHERE w.household_id=$1 ORDER BY w.id LIMIT 161`, a.home)
	if err != nil {
		return err
	}
	defer rows.Close()
	var points []control.Point
	var edges []control.Wall
	seen := map[string]bool{}
	node := func(x, y float64) string {
		key := fmt.Sprintf("%g/%g", x, y)
		if !seen[key] {
			points = append(points, control.Point{ID: key, X: x, Y: y})
			seen[key] = true
		}
		return key
	}
	for rows.Next() {
		var w PlanWall
		if err = rows.Scan(&w.ID, &w.AX, &w.AY, &w.BX, &w.BY, &w.ArcExtent, &w.Thickness); err != nil {
			return err
		}
		if w.ArcExtent != 0 || len(l.lines) >= 160 {
			return agentInvalid("追加只支持最多 160 面直墙的户型。")
		}
		l.ids = append(l.ids, w.ID)
		l.lines = append(l.lines, w)
		edges = append(edges, control.Wall{A: node(w.AX, w.AY), B: node(w.BX, w.BY)})
	}
	if err = rows.Err(); err != nil {
		return err
	}
	l.result = control.Derive(points, edges)
	if len(l.result.Rings) == 0 || l.result.OpenWalls > 0 {
		return agentInvalid("请先导入户型或完成墙体闭合。")
	}
	names, err := a.tx.Query(a.ctx, "SELECT polygon_hash,name,kind FROM room_name WHERE household_id=$1", a.home)
	if err != nil {
		return err
	}
	defer names.Close()
	for names.Next() {
		var r roomHint
		if err = names.Scan(&r.Hash, &r.Name, &r.Kind); err != nil {
			return err
		}
		l.known[r.Hash] = r
	}
	return names.Err()
}

func project(x, y, ax, ay, bx, by float64) (float64, float64, float64) {
	dx, dy := bx-ax, by-ay
	k := min(1., max(0., ((x-ax)*dx+(y-ay)*dy)/max(1e-12, dx*dx+dy*dy)))
	px, py := ax+dx*k, ay+dy*k
	return px, py, math.Hypot(px-x, py-y)
}
func nearestRing(x, y float64, r control.Ring) (float64, float64, float64) {
	inside := false
	px, py, dist := x, y, math.Inf(1)
	for j, b := range r.Points {
		a := r.Points[(j+len(r.Points)-1)%len(r.Points)]
		if (b.Y > y) != (a.Y > y) && x < (a.X-b.X)*(y-b.Y)/(a.Y-b.Y)+b.X {
			inside = !inside
		}
		if u, v, d := project(x, y, a.X, a.Y, b.X, b.Y); d < dist {
			px, py, dist = u, v, d
		}
	}
	if inside {
		return x, y, 0
	}
	return px, py, dist
}
func (l *agentLayout) place(d draftObject, t ItemType) (placement, error) {
	p := placement{draftObject: d, Catalog: t.CapabilitiesVersion}
	if t.Mount == "wall" {
		best := math.Inf(1)
		var chosen PlanWall
		for j, w := range l.lines {
			x, y, dist := project(d.X, d.Y, w.AX, w.AY, w.BX, w.BY)
			if dist > 50 || math.Hypot(w.BX-w.AX, w.BY-w.AY) < t.DefaultWidth {
				continue
			}
			// A left-facing curtain is anchored at its right end. Only orient
			// NEW walls, and never change the axis underneath an earlier item.
			if len(l.walls) > 0 && (w.BX-w.AX)*math.Cos(d.Rotation*math.Pi/180)+(w.BY-w.AY)*math.Sin(d.Rotation*math.Pi/180) < -0.01 &&
				!slices.ContainsFunc(l.preview.Objects, func(prev placement) bool { return prev.Wall != nil && *prev.Wall == j }) {
				w.AX, w.BX = w.BX, w.AX
				w.AY, w.BY = w.BY, w.AY
			}
			u, v, rot, offset := placeOnWall(w, math.Hypot(x-w.AX, y-w.AY), t.DefaultWidth)
			score := math.Hypot(u-d.X, v-d.Y)
			if score >= best {
				continue
			}
			best = score
			chosen = w
			idx := j
			p.Wall, p.Offset, p.X, p.Y, p.Rotation = &idx, &offset, u, v, rot
		}
		if p.Wall == nil || best > 55 {
			return p, agentInvalid("「" + p.Name + "」离适配墙面过远，请检查比例和坐标。")
		}
		p.Reason = "吸附墙面"
		l.lines[*p.Wall] = chosen
	}
	best := math.Inf(1)
	var ring control.Ring
	var px, py float64
	for _, r := range l.result.Rings {
		x, y, dist := nearestRing(p.X, p.Y, r)
		if dist > 35 || p.Wall != nil && dist > 0.01 {
			continue
		}
		if r.Hash == d.Hash || d.Room != "" && l.known[r.Hash].Name == d.Room {
			dist -= 0.1
		}
		if p.Wall != nil {
			angle := p.Rotation * math.Pi / 180
			if _, _, side := nearestRing(p.X-2*math.Sin(angle), p.Y+2*math.Cos(angle), r); side == 0 {
				dist -= 0.04
			}
		}
		if dist < best {
			best, ring, px, py = dist, r, x, y
		}
	}
	if ring.Hash == "" {
		return p, agentInvalid("「" + p.Name + "」超出户型，请核对坐标系或比例。")
	}
	p.Hash = ring.Hash
	if p.Wall == nil && math.Hypot(px-p.X, py-p.Y) > 0.01 {
		// Move across the edge to a tested point inside, including re-entrant corners.
		found := false
		for _, dx := range []float64{0, 6, -6} {
			for _, dy := range []float64{0, 6, -6} {
				if dx == 0 && dy == 0 {
					continue
				}
				x, y := px+dx, py+dy
				if _, _, dist := nearestRing(x, y, ring); dist == 0 && !touchesEdge(x, y, ring) {
					p.X, p.Y, p.Reason = x, y, "移回房间"
					found = true
					break
				}
			}
			if found {
				break
			}
		}
		if !found {
			return p, agentInvalid("请手动校准「" + d.Name + "」的位置。")
		}
	}
	p.Fixed = math.Abs(p.X-d.X)+math.Abs(p.Y-d.Y) > 0.01 || p.Rotation != d.Rotation
	return p, nil
}

func touchesEdge(x, y float64, r control.Ring) bool {
	for n, b := range r.Points {
		a := r.Points[(n+1)%len(r.Points)]
		if _, _, d := project(x, y, a.X, a.Y, b.X, b.Y); d < 0.01 {
			return true
		}
	}
	return false
}

func (l *agentLayout) queue(batch *pgx.Batch, home uuid.UUID) error {
	for _, r := range l.preview.Names {
		batch.Queue("INSERT INTO room_name(household_id,polygon_hash,name,kind) VALUES($1,$2,$3,$4)", home, r.Hash, r.Name, r.Kind)
	}
	for _, p := range l.preview.Objects {
		id := uuid.New()
		t := l.types[p.Type]
		var wall *uuid.UUID
		if p.Wall != nil {
			wall = &l.ids[*p.Wall]
		}
		batch.Queue(`INSERT INTO item(id,household_id,type_key,name,room_hash,x,y,rotation,attrs,wall_id,wall_offset)
   VALUES ($1,$2,$3,$4,NULLIF($5,''),$6,$7,$8,'{}'::jsonb,$9,$10)`, id, home, t.Key, p.Name, p.Hash, p.X, p.Y, p.Rotation, wall, p.Offset)
		if t.Kind == "device" {
			for _, state := range initialStates(t.Capabilities) {
				if !json.Valid(state.Value) {
					return agentInvalid("设备初始值无效。")
				}
				batch.Queue("INSERT INTO capability_state(item_id,capability_key,value,source,updated_at) VALUES($1,$2,$3,'device',now())", id, state.Key, state.Value)
			}
		}
	}
	return nil
}

func (l *agentLayout) counts() (mounted, assigned int) {
	for _, item := range l.preview.Objects {
		if item.Wall != nil {
			mounted++
		}
		if item.Hash != "" {
			assigned++
		}
	}
	return
}

// Resolve the original #97 room edits and smart layout with the same transaction,
// version claim and single-use approval as uploaded plans. Preview wall IDs are
// ephemeral, so the signed placements bind to the deterministic segment index.
func (l *agentLayout) renovation(a *agentRequest, plan agentPlan) error {
	rooms, err := validateAgentRooms(plan.Rooms, l.result.Rings)
	if err != nil {
		return err
	}
	l.preview.Names = rooms
	if len(plan.Items) == 0 {
		return nil
	}
	catalog, err := a.loadItemTypesTx()
	if err != nil {
		return err
	}
	walls, openings, _ := buildPreviewPlanGeometry(l.walls)
	drafts := make([]agentDraftItem, len(plan.Items))
	for n, d := range plan.Items {
		drafts[n] = agentDraftItem{Name: d.Name, TypeKey: d.Type, X: d.X, Y: d.Y, Rotation: d.Rotation, RoomHash: d.Hash}
	}
	objects, warnings, err := resolveAgentItems(drafts, l.result.Rings, rooms, walls, openings, catalog)
	if err != nil {
		return err
	}
	l.conflicts = warnings
	for _, v := range objects {
		k := v.Type.Key
		typ := v.Type
		typ.Key = store.StoredTypeKey(a.ctx, k)
		l.types[k] = typ
		p := placement{draftObject: draftObject{Name: v.Name, Type: k, X: v.X, Y: v.Y, Rotation: v.Rotation}, Offset: v.WallOffset, Catalog: typ.CapabilitiesVersion}
		if v.RoomHash != nil {
			p.Hash = *v.RoomHash
		}
		if v.WallID != nil {
			n := slices.IndexFunc(walls, func(w PlanWall) bool { return w.ID == *v.WallID })
			if n < 0 {
				return agentStale()
			}
			p.Wall = &n
		}
		l.preview.Objects = append(l.preview.Objects, p)
	}
	return nil
}
