package api

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	openapi_types "github.com/oapi-codegen/runtime/types"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

// Limit the import vocabulary to orthogonal centimetre geometry, optional room
// names/kinds, and optional draft furniture/device placements. No images,
// existing identifiers, bindings or device commands.
type agentOpening struct {
	Kind   string `json:"kind"`
	Offset int    `json:"offset"`
	Width  int    `json:"width"`
}

type agentWall struct {
	AX        int            `json:"ax"`
	AY        int            `json:"ay"`
	BX        int            `json:"bx"`
	BY        int            `json:"by"`
	Thickness int            `json:"thickness"`
	Openings  []agentOpening `json:"openings"`
}

type agentPlan struct {
	Version int64            `json:"version"`
	Walls   []agentWall      `json:"walls"`
	Rooms   []agentRoom      `json:"rooms,omitempty"`
	Items   []agentDraftItem `json:"items,omitempty"`
}

func (w agentWall) contains(x, y int) bool {
	return w.AX <= x && x <= w.BX && w.AY <= y && y <= w.BY
}

func (w agentWall) canCut(d int) bool {
	for _, o := range w.Openings {
		if o.Offset < d && d < o.Offset+o.Width {
			return false
		}
	}
	return true
}

// Reuse the room engine for validation. It already understands T junctions;
// a strict cross must first become two T junctions, without splitting a door.
func validateAgentPlan(walls []agentWall) ([]agentWall, control.Result, error) {
	var empty control.Result
	if len(walls) < 4 || len(walls) > 100 {
		return nil, empty, agentInvalid("仅支持 4 至 100 面正交直墙。")
	}
	touch := make([][]int, len(walls))
	cuts := make([][]int, len(walls))
	holes := 0
	for i, w := range walls {
		if !(w.AX == w.BX && w.AY < w.BY || w.AY == w.BY && w.AX < w.BX) ||
			w.AX < 0 || w.AY < 0 || w.BX > maxCoordinate || w.BY > maxCoordinate || w.Thickness < 1 || w.Thickness > maxWallThick {
			return nil, empty, agentInvalid(fmt.Sprintf("第 %d 面墙的方向、坐标或厚度无效。", i+1))
		}
		length := w.BX - w.AX + w.BY - w.AY
		cuts[i] = []int{0, length}
		holes += len(w.Openings)
		if holes > 150 || len(w.Openings) > 20 {
			return nil, empty, agentInvalid("门窗数量超过限制。")
		}
		occupied := 0
		slices.SortFunc(w.Openings, func(a, b agentOpening) int { return cmp.Compare(a.Offset, b.Offset) })
		for _, o := range w.Openings {
			if (o.Kind != "door" && o.Kind != "window") || o.Offset < occupied || o.Width < 1 || o.Width > length || o.Offset > length-o.Width {
				return nil, empty, agentInvalid(fmt.Sprintf("第 %d 面墙的门窗超出范围或重叠。", i+1))
			}
			occupied = o.Offset + o.Width
		}
	}
	for i, w := range walls {
		first, last := false, false
		for j, o := range walls {
			if i == j {
				continue
			}
			first = first || o.contains(w.AX, w.AY)
			last = last || o.contains(w.BX, w.BY)
			if w.BX < o.AX || o.BX < w.AX || w.BY < o.AY || o.BY < w.AY {
				continue
			}
			touch[i] = append(touch[i], j)
			if w.AX == o.AX && w.BX == o.BX && w.AY < o.BY && w.BY > o.AY ||
				w.AY == o.AY && w.BY == o.BY && w.AX < o.BX && w.BX > o.AX {
				return nil, empty, agentInvalid("请移除重复或重叠的墙。")
			}
			if w.AY == w.BY && o.AX == o.BX && w.AX < o.AX && o.AX < w.BX && o.AY < w.AY && w.AY < o.BY {
				if w.canCut(o.AX - w.AX) {
					cuts[i] = append(cuts[i], o.AX-w.AX)
				} else if o.canCut(w.AY - o.AY) {
					cuts[j] = append(cuts[j], w.AY-o.AY)
				} else {
					return nil, empty, agentInvalid("两扇门窗在墙体交点重合，请先修正。")
				}
			}
		}
		if !first || !last {
			return nil, empty, agentInvalid(fmt.Sprintf("第 %d 面墙有悬空端点。", i+1))
		}
	}
	seen := map[int]bool{0: true}
	pending := []int{0}
	for len(pending) > 0 {
		curr := pending[0]
		pending = pending[1:]
		for _, j := range touch[curr] {
			if !seen[j] {
				seen[j] = true
				pending = append(pending, j)
			}
		}
	}
	if len(seen) != len(walls) {
		return nil, empty, agentInvalid("存在多组独立墙体，请选择一个楼层后再导入。")
	}

	var out []agentWall
	var points []control.Point
	var edges []control.Wall
	ids := map[[2]int]string{}
	node := func(x, y int) string {
		key := [2]int{x, y}
		if id, ok := ids[key]; ok {
			return id
		}
		id := fmt.Sprintf("%d,%d", x, y)
		points = append(points, control.Point{ID: id, X: float64(x), Y: float64(y)})
		ids[key] = id
		return id
	}
	for i, w := range walls {
		parts := cuts[i]
		slices.Sort(parts)
		for n := 1; n < len(parts); n++ {
			lo, hi := parts[n-1], parts[n]
			piece := w
			piece.Openings = nil
			if w.AX == w.BX {
				piece.AY = w.AY + lo
				piece.BY = w.AY + hi
			} else {
				piece.AX = w.AX + lo
				piece.BX = w.AX + hi
			}
			for _, o := range w.Openings {
				if o.Offset >= lo && o.Offset < hi {
					o.Offset -= lo
					piece.Openings = append(piece.Openings, o)
				}
			}
			out = append(out, piece)
			if len(out) > 160 {
				return nil, empty, agentInvalid("交点过多，请简化墙体。")
			}
			edges = append(edges, control.Wall{A: node(piece.AX, piece.AY), B: node(piece.BX, piece.BY)})
		}
	}
	result := control.Derive(points, edges)
	if len(result.Rings) == 0 || result.OpenWalls > 0 {
		return nil, empty, agentInvalid("有墙尚未围成房间，请核对交点。")
	}
	return out, result, nil
}

// Bind the preview to the full layout revision from the same locked row.
// The public wall version alone does not track furniture and image edits.
func (a *agentRequest) checkEmptyPlan(version int64) (int64, error) {
	if !a.tools.Enabled || !a.tools.Trace || a.account.Role != "admin" {
		return 0, agentDenied()
	}
	var current, revision int64
	err := a.tx.QueryRow(a.ctx, `SELECT version,layout_revision FROM plan_meta WHERE household_id=$1 FOR UPDATE`, a.home).Scan(&current, &revision)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && current != version {
		return 0, agentStale()
	}
	if err != nil {
		return 0, err
	}
	var used bool
	err = a.tx.QueryRow(a.ctx, `SELECT EXISTS(SELECT 1 FROM wall WHERE household_id=$1)
        OR EXISTS(SELECT 1 FROM item WHERE household_id=$1)
        OR EXISTS(SELECT 1 FROM room_name WHERE household_id=$1)`, a.home).Scan(&used)
	if err != nil {
		return 0, err
	}
	if used {
		return 0, &agentError{409, "CONFLICT", "仅允许应用到没有墙、物品和房间名称的新户型。现有布局不会被替换。"}
	}
	return revision, nil
}

func (a *agentRequest) previewPlan() (any, error) {
	var plan agentPlan
	if err := a.decode(&plan); err != nil {
		return nil, err
	}
	revision, err := a.checkEmptyPlan(plan.Version)
	if err != nil {
		return nil, err
	}
	pieces, result, err := validateAgentPlan(plan.Walls)
	if err != nil {
		return nil, err
	}
	validatedRooms, err := validateAgentRooms(plan.Rooms, result.Rings)
	if err != nil {
		return nil, err
	}
	previewWalls, previewOpenings, openingSegments := buildPreviewPlanGeometry(pieces)
	inferredRooms := control.InferRooms(result.Rings, openingSegments)

	typeCache, err := a.loadItemTypesTx()
	if err != nil {
		return nil, err
	}

	resolvedItems, conflicts, err := resolveAgentItems(plan.Items, result.Rings, validatedRooms, previewWalls, previewOpenings, typeCache)
	if err != nil {
		return nil, err
	}
	suggestedItems := buildSmartLayoutSuggestions(inferredRooms, validatedRooms, result.Rings, previewWalls, previewOpenings, typeCache)

	ticket, err := a.approve("plan", []any{plan, revision}, uuid.Nil)
	if err != nil {
		return nil, err
	}
	var area float64
	for _, r := range result.Rings {
		area += r.AreaM2
	}
	// Always count the normalized pieces the server would really insert.
	// A cross can split one drawn line into two database walls.
	doors, windows := 0, 0
	for _, wall := range pieces {
		for _, o := range wall.Openings {
			if o.Kind == "door" {
				doors++
			} else {
				windows++
			}
		}
	}
	wallMountedCount, roomAssignedCount := 0, 0
	for _, it := range resolvedItems {
		if it.WallMounted {
			wallMountedCount++
		}
		if it.RoomHash != nil {
			roomAssignedCount++
		}
	}
	return map[string]any{
		"token":             ticket.Token,
		"expires":           ticket.Expires,
		"rooms":             len(result.Rings),
		"segments":          len(pieces),
		"doors":             doors,
		"windows":           windows,
		"area":              math.Round(area*100) / 100,
		"inferredRooms":     inferredRooms,
		"suggestedItems":    suggestedItems,
		"roomNameCount":     len(validatedRooms),
		"itemCount":         len(resolvedItems),
		"wallMountedCount":  wallMountedCount,
		"roomAssignedCount": roomAssignedCount,
		"conflicts":         conflicts,
	}, nil
}

func (a *agentRequest) applyPlan() (any, error) {
	var body struct {
		agentPlan
		Token uuid.UUID `json:"token"`
	}
	if err := a.decode(&body); err != nil {
		return nil, err
	}
	if body.Token == uuid.Nil || pageKey(a.req) == "" {
		return nil, agentStale()
	}
	revision, err := a.checkEmptyPlan(body.Version)
	if err != nil {
		return nil, err
	}
	pieces, result, err := validateAgentPlan(body.Walls)
	if err != nil {
		return nil, err
	}
	validatedRooms, err := validateAgentRooms(body.Rooms, result.Rings)
	if err != nil {
		return nil, err
	}
	var typeCache map[string]ItemType
	if len(body.Items) > 0 {
		typeCache, err = a.loadItemTypesTx()
		if err != nil {
			return nil, err
		}
	}
	if err = store.ClaimCheckedLayout(a.ctx, a.tx); err != nil {
		if errors.Is(err, store.ErrLayoutChanged) {
			return nil, agentStale()
		}
		return nil, err
	}
	if _, err = a.approve("plan", []any{body.agentPlan, revision}, body.Token); err != nil {
		return nil, err
	}

	// The revision claim, ticket, walls, openings, room names and items share one transaction.
	// The import never replaces existing geometry or furniture.
	var batch pgx.Batch
	corners := map[[2]int]uuid.UUID{}
	node := func(x, y int) uuid.UUID {
		key := [2]int{x, y}
		if id, ok := corners[key]; ok {
			return id
		}
		id := uuid.New()
		corners[key] = id
		batch.Queue(`INSERT INTO corner (id,household_id,x,y) VALUES($1,$2,$3,$4)`, id, a.home, x, y)
		return id
	}
	insertedWalls := make([]PlanWall, 0, len(pieces))
	var insertedOpenings []PlanOpening
	for _, w := range pieces {
		id := uuid.New()
		first, last := node(w.AX, w.AY), node(w.BX, w.BY)
		batch.Queue(`INSERT INTO wall(id,household_id,a,b,thickness) VALUES($1,$2,$3,$4,$5)`, id, a.home, first, last, w.Thickness)
		insertedWalls = append(insertedWalls, PlanWall{
			ID:        openapi_types.UUID(id),
			AID:       openapi_types.UUID(first),
			BID:       openapi_types.UUID(last),
			AX:        float64(w.AX),
			AY:        float64(w.AY),
			BX:        float64(w.BX),
			BY:        float64(w.BY),
			Thickness: float64(w.Thickness),
		})
		for _, o := range w.Openings {
			height, sill := 210, 0
			if o.Kind == "window" {
				height, sill = 120, 90
			}
			batch.Queue(`INSERT INTO opening(wall_id,kind,"offset",width,height,sill) VALUES($1,$2,$3,$4,$5,$6)`, id, o.Kind, o.Offset, o.Width, height, sill)
			insertedOpenings = append(insertedOpenings, PlanOpening{
				ID:     openapi_types.UUID(uuid.New()),
				WallID: openapi_types.UUID(id),
				Kind:   o.Kind,
				Offset: float64(o.Offset),
				Width:  float64(o.Width),
				Height: float64(height),
				Sill:   float64(sill),
			})
		}
	}
	for _, rm := range validatedRooms {
		batch.Queue(
			`INSERT INTO room_name (household_id, polygon_hash, name, kind) VALUES($1,$2,$3,$4)
			 ON CONFLICT (household_id, polygon_hash) DO UPDATE SET name = EXCLUDED.name, kind = EXCLUDED.kind`,
			a.home, rm.Hash, rm.Name, rm.Kind,
		)
	}
	if err = a.tx.SendBatch(a.ctx, &batch).Close(); err != nil {
		return nil, err
	}

	itemsCreated := 0
	wallMounted := 0
	if len(body.Items) > 0 {
		resolvedItems, _, err := resolveAgentItems(body.Items, result.Rings, validatedRooms, insertedWalls, insertedOpenings, typeCache)
		if err != nil {
			return nil, err
		}
		for _, it := range resolvedItems {
			var states []store.InitialState
			if it.Type.Kind == "device" {
				states = initialStates(it.Type.Capabilities)
			}
			_, err := store.InsertItemTx(a.ctx, a.tx, store.ItemCreate{
				TypeKey:    store.StoredTypeKey(a.ctx, it.Type.Key),
				Name:       it.Name,
				RoomHash:   it.RoomHash,
				X:          it.X,
				Y:          it.Y,
				Rotation:   it.Rotation,
				Attrs:      json.RawMessage(`{}`),
				States:     states,
				WallID:     it.WallID,
				WallOffset: it.WallOffset,
			})
			if err != nil {
				return nil, err
			}
			itemsCreated++
			if it.WallMounted {
				wallMounted++
			}
		}
	}

	v, err := bumpPlanVersionTx(a.ctx, a.tx, householdPGUUID(a.ctx))
	return map[string]any{
		"version":     v,
		"roomsNamed":  len(validatedRooms),
		"itemsAdded":  itemsCreated,
		"wallMounted": wallMounted,
	}, err
}
