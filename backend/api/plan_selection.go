package api

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
	storegen "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store/gen"
)

type selectionStore interface {
	transformSelection(context.Context, gen.TransformSelectionJSONBody) (gen.PlanSelection, error)
}

type selectionError string

func (e selectionError) Error() string { return string(e) }

func validateSelection(b gen.TransformSelectionJSONBody) error {
	n := len(b.WallIds) + len(b.ItemIds)
	if !b.Action.Valid() || n == 0 || n > 1000 {
		return selectionError("请选择 1–1000 个对象和有效操作")
	}
	seen := make(map[uuid.UUID]bool, n)
	for _, ids := range [][]uuid.UUID{b.WallIds, b.ItemIds} {
		for _, id := range ids {
			if id == uuid.Nil || seen[id] {
				return selectionError("选区含有无效或重复的对象")
			}
			seen[id] = true
		}
	}
	if math.Abs(b.X) > maxCoordinate || math.Abs(b.Y) > maxCoordinate {
		return selectionError("变换超出画布范围")
	}
	switch b.Action {
	case gen.Rotate:
		if b.Degrees == 0 || math.Abs(b.Degrees) >= 360 {
			return selectionError("请输入非零且小于 360° 的旋转角度")
		}
	case gen.Copy, gen.Move:
		if b.X == 0 && b.Y == 0 {
			return selectionError("请指定不同的落点")
		}
	}
	return nil
}

func (s *Server) TransformSelection(w http.ResponseWriter, r *http.Request) {
	if !requireAdmin(w, r) {
		return
	}
	var b gen.TransformSelectionJSONBody
	if !decodeJSONBody(w, r, &b) {
		return
	}
	if err := validateSelection(b); err != nil {
		writeError(w, 400, gen.VALIDATIONFAILED, err.Error())
		return
	}
	repo, ok := s.plan.(selectionStore)
	if !ok {
		writeError(w, 500, gen.INTERNAL, "当前存储不支持批量编辑")
		return
	}
	result, err := repo.transformSelection(r.Context(), b)
	var invalid selectionError
	var pgErr *pgconn.PgError
	switch {
	case err == nil:
		writeJSON(w, 200, result)
	case errors.As(err, &invalid):
		writeError(w, 400, gen.VALIDATIONFAILED, invalid.Error())
	case errors.Is(err, ErrPlanConflict), errors.Is(err, pgx.ErrNoRows):
		writeError(w, 409, gen.CONFLICT, "选区已变化，请重新读取户型")
	case errors.As(err, &pgErr) && pgErr.Code == "23505":
		writeError(w, 409, gen.CONFLICT, "目标位置已有重合的墙，请调整选区或落点")
	default:
		s.log.ErrorContext(r.Context(), "批量编辑失败", "err", err)
		writeError(w, 500, gen.INTERNAL, "批量编辑失败，原户型已保留")
	}
}

// 以厘米为单位，消除三角函数的浮点尾差，确保旋转后重合的端点可以共用。
func transformPoint(b gen.TransformSelectionJSONBody, x, y float64) (float64, float64) {
	if b.Action == gen.Rotate {
		sin, cos := math.Sincos(b.Degrees * math.Pi / 180)
		dx, dy := x-b.X, y-b.Y
		x, y = b.X+dx*cos-dy*sin, b.Y+dx*sin+dy*cos
	} else {
		x, y = x+b.X, y+b.Y
	}
	return math.Round(x*1e8) / 1e8, math.Round(y*1e8) / 1e8
}

func (p *PGPlan) transformSelection(ctx context.Context, b gen.TransformSelectionJSONBody) (gen.PlanSelection, error) {
	out := gen.PlanSelection{WallIds: []uuid.UUID{}, ItemIds: []uuid.UUID{}}
	err := store.WithLayoutTx(ctx, p.pool, func(tx pgx.Tx) error {
		q := p.queries.WithTx(tx)
		version, err := q.GetPlanVersion(ctx)
		if err != nil {
			return err
		}
		if version != b.Version {
			return ErrPlanConflict
		}
		if b.Action == gen.Delete {
			for _, id := range b.ItemIds {
				n, err := q.DeleteItem(ctx, pgtype.UUID{Bytes: id, Valid: true})
				if err != nil {
					return err
				}
				if n == 0 {
					return ErrPlanConflict
				}
			}
			for _, id := range b.WallIds {
				n, err := q.DeleteWall(ctx, pgtype.UUID{Bytes: id, Valid: true})
				if err != nil {
					return err
				}
				if n == 0 {
					return ErrPlanConflict
				}
			}
		} else {
			walls, err := transformWalls(ctx, tx, q, b, &out)
			if err != nil {
				return err
			}
			if err := transformItems(ctx, tx, q, b, walls, &out); err != nil {
				return err
			}
		}
		hh := householdPGUUID(ctx)
		if len(b.WallIds) > 0 {
			if err := deleteOrphanCornersTx(ctx, tx, hh); err != nil {
				return err
			}
		}
		_, err = bumpPlanVersionTx(ctx, tx, hh)
		return err
	})
	return out, err
}

func transformWalls(ctx context.Context, tx pgx.Tx, q *storegen.Queries, b gen.TransformSelectionJSONBody, out *gen.PlanSelection) (map[uuid.UUID]uuid.UUID, error) {
	ids := make(map[uuid.UUID]uuid.UUID, len(b.WallIds))
	if len(b.WallIds) == 0 {
		return ids, nil
	}
	hh := householdPGUUID(ctx)
	rows, err := q.ListWalls(ctx)
	if err != nil {
		return nil, err
	}
	originals := make(map[uuid.UUID]storegen.ListWallsRow, len(rows))
	for _, w := range rows {
		originals[apiUUID(w.ID)] = w
	}
	if b.Action != gen.Copy {
		// 正方形整组转 90° 时各墙会交换位置。临时端点只存在于事务内，
		// 避免中间状态触发墙唯一约束，保留原墙 ID 和所有外键。
		for i, id := range b.WallIds {
			if _, ok := originals[id]; !ok {
				return nil, ErrPlanConflict
			}
			if _, err := tx.Exec(ctx, `WITH tmp AS (INSERT INTO corner(household_id,x,y) VALUES ($3,-1,$1) RETURNING id)
    UPDATE wall SET a=tmp.id FROM tmp WHERE wall.id=$2`, float64(i), id, hh); err != nil {
				return nil, err
			}
		}
	}
	for _, id := range b.WallIds {
		w, ok := originals[id]
		if !ok {
			return nil, ErrPlanConflict
		}
		ax, ay := transformPoint(b, w.Ax, w.Ay)
		bx, by := transformPoint(b, w.Bx, w.By)
		in := WallInput{AX: ax, AY: ay, BX: bx, BY: by, Thickness: w.Thickness, ArcExtent: w.ArcExtent}
		if msg, ok := validateWall(in); !ok {
			return nil, selectionError(msg)
		}
		a, err := upsertCornerTx(ctx, tx, hh, ax, ay)
		if err != nil {
			return nil, err
		}
		z, err := upsertCornerTx(ctx, tx, hh, bx, by)
		if err != nil {
			return nil, err
		}
		target := id
		if b.Action == gen.Copy {
			if err := tx.QueryRow(ctx, `INSERT INTO wall(household_id,a,b,thickness,height,arc_extent)
    SELECT household_id,$1,$2,thickness,height,arc_extent FROM wall WHERE id=$3 RETURNING id`, a, z, id).Scan(&target); err != nil {
				return nil, err
			}
			if _, err := tx.Exec(ctx, `INSERT INTO opening(wall_id,kind,"offset",width,height,sill)
    SELECT $1,kind,"offset",width,height,sill FROM opening WHERE wall_id=$2`, target, id); err != nil {
				return nil, err
			}
		} else {
			if _, err := q.UpdateWall(ctx, storegen.UpdateWallParams{ID: w.ID, A: a, B: z, Thickness: w.Thickness, ArcExtent: w.ArcExtent}); err != nil {
				return nil, err
			}
			if err := repositionWallItems(ctx, q, id, in); err != nil {
				return nil, err
			}
		}
		ids[id] = target
		out.WallIds = append(out.WallIds, target)
	}
	return ids, nil
}

// 在同一事务中用变换后的墙重新判定已命名房间。新副本不能继承原房间的设备归属。
func namedRings(ctx context.Context, tx pgx.Tx) ([]control.Ring, error) {
	hh := householdPGUUID(ctx)
	cRows, err := tx.Query(ctx, `SELECT id, x, y FROM corner WHERE household_id = $1 ORDER BY id`, hh)
	if err != nil {
		return nil, err
	}
	var corners []PlanCorner
	for cRows.Next() {
		var id pgtype.UUID
		var x, y float64
		if err := cRows.Scan(&id, &x, &y); err != nil {
			cRows.Close()
			return nil, err
		}
		corners = append(corners, PlanCorner{ID: apiUUID(id), X: x, Y: y})
	}
	cRows.Close()
	if err := cRows.Err(); err != nil {
		return nil, err
	}

	wRows, err := tx.Query(ctx, `
		SELECT w.id, w.a, w.b, ca.x, ca.y, cb.x, cb.y, w.thickness, w.arc_extent
		FROM wall w
		JOIN corner ca ON ca.id = w.a
		JOIN corner cb ON cb.id = w.b
		WHERE w.household_id = $1
		ORDER BY w.id
	`, hh)
	if err != nil {
		return nil, err
	}
	var walls []PlanWall
	for wRows.Next() {
		var id, a, b pgtype.UUID
		var ax, ay, bx, by, thickness, arc float64
		if err := wRows.Scan(&id, &a, &b, &ax, &ay, &bx, &by, &thickness, &arc); err != nil {
			wRows.Close()
			return nil, err
		}
		walls = append(walls, PlanWall{
			ID: apiUUID(id), AID: apiUUID(a), BID: apiUUID(b),
			AX: ax, AY: ay, BX: bx, BY: by, Thickness: thickness, ArcExtent: arc,
		})
	}
	wRows.Close()
	if err := wRows.Err(); err != nil {
		return nil, err
	}

	nRows, err := tx.Query(ctx, `SELECT polygon_hash FROM room_name WHERE household_id = $1`, hh)
	if err != nil {
		return nil, err
	}
	named := make(map[string]bool)
	for nRows.Next() {
		var h string
		if err := nRows.Scan(&h); err != nil {
			nRows.Close()
			return nil, err
		}
		named[h] = true
	}
	nRows.Close()
	if err := nRows.Err(); err != nil {
		return nil, err
	}

	result, _ := derivePlan(corners, walls)
	var rings []control.Ring
	for _, r := range result.Rings {
		if named[r.Hash] {
			rings = append(rings, r)
		}
	}
	return rings, nil
}

func namedRoomAt(rooms []control.Ring, x, y float64) string {
	for _, room := range rooms {
		inside := false
		for i, a := range room.Points {
			b := room.Points[(i+1)%len(room.Points)]
			if (a.Y > y) != (b.Y > y) && x < a.X+(b.X-a.X)*(y-a.Y)/(b.Y-a.Y) {
				inside = !inside
			}
		}
		if inside {
			return room.Hash
		}
	}
	return ""
}

func transformItems(ctx context.Context, tx pgx.Tx, q *storegen.Queries, b gen.TransformSelectionJSONBody, walls map[uuid.UUID]uuid.UUID, out *gen.PlanSelection) error {
	ids := b.ItemIds
	if b.Action == gen.Copy {
		// 复制墙时自动包含墙上的设备；框选同时命中两者时只复制一次。
		seen := map[uuid.UUID]bool{}
		for _, id := range ids {
			seen[id] = true
		}
		for _, wall := range b.WallIds {
			mounted, err := q.ListItemsOnWall(ctx, pgtype.UUID{Bytes: wall, Valid: true})
			if err != nil {
				return err
			}
			for _, it := range mounted {
				id := apiUUID(it.ID)
				if !seen[id] {
					ids = append(ids, id)
					seen[id] = true
				}
			}
		}
	}
	if len(ids) == 0 {
		return nil
	}
	rooms, err := namedRings(ctx, tx)
	if err != nil {
		return err
	}
	for _, id := range ids {
		item, err := q.GetItem(ctx, pgtype.UUID{Bytes: id, Valid: true})
		if err != nil {
			return err
		}
		var mount *uuid.UUID
		if item.WallID.Valid {
			wall, ok := walls[apiUUID(item.WallID)]
			if !ok {
				return selectionError("挂墙物品需要与所在的墙一起选择")
			}
			mount = &wall
			if b.Action != gen.Copy {
				out.ItemIds = append(out.ItemIds, id)
				continue
			}
		}
		x, y := transformPoint(b, item.X, item.Y)
		angle := math.Mod(item.Rotation+360, 360)
		if b.Action == gen.Rotate {
			angle = math.Mod(angle+b.Degrees+360, 360)
		}
		if msg, ok := validatePosition(x, y, angle); !ok {
			return selectionError(msg)
		}
		if b.Action == gen.Copy {
			typ, err := q.GetItemType(ctx, item.TypeKey)
			if err != nil {
				return err
			}
			var caps []Capability
			if err := json.Unmarshal(typ.Capabilities, &caps); err != nil {
				return err
			}
			name := []rune(item.Name)
			in := store.ItemCreate{TypeKey: item.TypeKey, Name: string(name[:min(len(name), 61)]) + " 副本", X: x, Y: y, Rotation: angle, States: initialStates(caps), WallID: mount}
			if mount != nil {
				in.WallOffset = &item.WallOffset.Float64
			}
			// 不复制真实设备绑定或运行状态。
			if item.Kind == "furniture" {
				in.Attrs = item.Attrs
				if item.Status.Valid {
					in.Status = &item.Status.String
				}
			}
			if hash := namedRoomAt(rooms, x, y); hash != "" {
				in.RoomHash = &hash
			}
			created, err := store.InsertItem(ctx, q, in)
			if err != nil {
				return err
			}
			id = apiUUID(created)
		} else {
			room := namedRoomAt(rooms, x, y)
			// 原地旋转保留手工房间，移动至未命名区域则清除旧归属。
			moved := math.Abs(x-item.X) > 1e-8 || math.Abs(y-item.Y) > 1e-8
			if _, err := q.UpdateItem(ctx, storegen.UpdateItemParams{
				ID: item.ID, PosSet: true, X: x, Y: y, Rotation: angle, RoomSet: moved, RoomHash: room,
			}); err != nil {
				return err
			}
		}
		out.ItemIds = append(out.ItemIds, id)
	}
	return nil
}
