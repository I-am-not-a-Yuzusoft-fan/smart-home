package api

import (
	"context"
	"errors"
	"fmt"
	"math"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	openapi_types "github.com/oapi-codegen/runtime/types"

	itemstore "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
	storegen "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store/gen"
)

// PGPlan 是 PlanStore 的 PostgreSQL 实现。
//
// 放在 api 包，和 PGAccounts 同一个理由：依赖方向是接口层 → 数据层。
// 如果放到 store 层并返回 api 的结构，依赖就拧成环了。
type PGPlan struct {
	pool    *pgxpool.Pool
	queries *storegen.Queries
}

// NewPGPlan 用连接池构造户型存储。
func NewPGPlan(pool *pgxpool.Pool) *PGPlan {
	return &PGPlan{pool: pool, queries: storegen.New(pool)}
}

func householdPGUUID(ctx context.Context) pgtype.UUID {
	return pgtype.UUID{Bytes: itemstore.HouseholdFrom(ctx), Valid: true}
}

func upsertCornerTx(ctx context.Context, tx pgx.Tx, hh pgtype.UUID, x, y float64) (pgtype.UUID, error) {
	var id pgtype.UUID
	err := tx.QueryRow(ctx, `
		INSERT INTO corner (household_id, x, y)
		VALUES ($1, $2, $3)
		ON CONFLICT (household_id, x, y) DO UPDATE SET x = EXCLUDED.x
		RETURNING id
	`, hh, x, y).Scan(&id)
	return id, err
}

// Removing a room contour must immediately invalidate grants. Keep historical
// room labels for undo, but never transfer device rights to a replacement room.
func geometryChanged(ctx context.Context, tx pgx.Tx, hh pgtype.UUID) (int64, error) {
	rings, err := namedRings(ctx, tx)
	if err != nil {
		return 0, err
	}
	hashes := make([]string, 0, len(rings))
	for _, ring := range rings {
		hashes = append(hashes, ring.Hash)
	}
	if _, err = tx.Exec(ctx, `UPDATE item SET room_hash=NULL,updated_at=now()
 WHERE household_id=$1 AND room_hash IS NOT NULL AND NOT (room_hash=ANY($2::text[]))`, hh, hashes); err != nil {
		return 0, err
	}
	return bumpPlanVersionTx(ctx, tx, hh)
}
func bumpPlanVersionTx(ctx context.Context, tx pgx.Tx, hh pgtype.UUID) (int64, error) {
	var v int64
	err := tx.QueryRow(ctx, `
		INSERT INTO plan_meta (id, household_id, version, updated_at)
		VALUES (1, $1, 2, now())
		ON CONFLICT (household_id) DO UPDATE
		SET version = plan_meta.version + 1, updated_at = now()
		RETURNING version
	`, hh).Scan(&v)
	return v, err
}

func deleteOrphanCornersTx(ctx context.Context, tx pgx.Tx, hh pgtype.UUID) error {
	_, err := tx.Exec(ctx, `
		DELETE FROM corner
		WHERE household_id = $1
		  AND id NOT IN (
			SELECT a FROM wall WHERE household_id = $1
			UNION
			SELECT b FROM wall WHERE household_id = $1
		  )
	`, hh)
	return err
}

func getWallByPairAndArcTx(ctx context.Context, tx pgx.Tx, hh, a, b pgtype.UUID, arc float64) (pgtype.UUID, error) {
	var id pgtype.UUID
	err := tx.QueryRow(ctx, `
		SELECT id FROM wall
		WHERE household_id = $1
		  AND ((a = $2 AND b = $3) OR (a = $3 AND b = $2))
		  AND arc_extent = $4
		LIMIT 1
	`, hh, a, b, arc).Scan(&id)
	return id, err
}

// LoadPlan 读当前家庭全部端点与墙。
func (p *PGPlan) LoadPlan(ctx context.Context) ([]PlanCorner, []PlanWall, error) {
	hh := householdPGUUID(ctx)
	cRows, err := p.pool.Query(ctx, `SELECT id, x, y FROM corner WHERE household_id = $1 ORDER BY id`, hh)
	if err != nil {
		return nil, nil, err
	}
	defer cRows.Close()
	outCorners := make([]PlanCorner, 0)
	for cRows.Next() {
		var id pgtype.UUID
		var x, y float64
		if err := cRows.Scan(&id, &x, &y); err != nil {
			return nil, nil, err
		}
		outCorners = append(outCorners, PlanCorner{ID: apiUUID(id), X: x, Y: y})
	}
	if err := cRows.Err(); err != nil {
		return nil, nil, err
	}

	wRows, err := p.pool.Query(ctx, `
		SELECT w.id, w.a, w.b, ca.x, ca.y, cb.x, cb.y, w.thickness, w.arc_extent
		FROM wall w
		JOIN corner ca ON ca.id = w.a
		JOIN corner cb ON cb.id = w.b
		WHERE w.household_id = $1
		ORDER BY w.id
	`, hh)
	if err != nil {
		return nil, nil, err
	}
	defer wRows.Close()
	outWalls := make([]PlanWall, 0)
	for wRows.Next() {
		var id, a, b pgtype.UUID
		var ax, ay, bx, by, thickness, arc float64
		if err := wRows.Scan(&id, &a, &b, &ax, &ay, &bx, &by, &thickness, &arc); err != nil {
			return nil, nil, err
		}
		outWalls = append(outWalls, PlanWall{
			ID:        apiUUID(id),
			AID:       apiUUID(a),
			BID:       apiUUID(b),
			AX:        ax,
			AY:        ay,
			BX:        bx,
			BY:        by,
			Thickness: thickness,
			ArcExtent: arc,
		})
	}
	if err := wRows.Err(); err != nil {
		return nil, nil, err
	}
	return outCorners, outWalls, nil
}

// CreateWall 在一个事务里：端点按坐标 upsert，再插入墙。
func (p *PGPlan) CreateWall(ctx context.Context, in WallInput) (bool, error) {
	hh := householdPGUUID(ctx)
	tx, err := itemstore.BeginLayout(ctx, p.pool)
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// 两个端点固定按 (x, y) 顺序 upsert，避免并发画反向墙死锁。
	firstX, firstY := in.AX, in.AY
	secondX, secondY := in.BX, in.BY
	aIsFirst := true
	if firstX > secondX || (firstX == secondX && firstY > secondY) {
		firstX, secondX = secondX, firstX
		firstY, secondY = secondY, firstY
		aIsFirst = false
	}

	a, err := upsertCornerTx(ctx, tx, hh, firstX, firstY)
	if err != nil {
		return false, err
	}
	b, err := upsertCornerTx(ctx, tx, hh, secondX, secondY)
	if err != nil {
		return false, err
	}
	if !aIsFirst {
		a, b = b, a
	}

	_, err = getWallByPairAndArcTx(ctx, tx, hh, a, b, in.ArcExtent)
	switch {
	case err == nil:
		if _, err := geometryChanged(ctx, tx, hh); err != nil {
			return false, fmt.Errorf("递增版本号: %w", err)
		}
		return false, tx.Commit(ctx)
	case errors.Is(err, pgx.ErrNoRows):
	default:
		return false, err
	}

	if _, err := tx.Exec(ctx, `
		INSERT INTO wall (household_id, a, b, thickness, arc_extent)
		VALUES ($1, $2, $3, $4, $5)
	`, hh, a, b, in.Thickness, in.ArcExtent); err != nil {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "23505" {
			if _, err := geometryChanged(ctx, tx, hh); err != nil {
				return false, fmt.Errorf("递增版本号: %w", err)
			}
			return false, tx.Commit(ctx)
		}
		return false, err
	}
	if _, err := geometryChanged(ctx, tx, hh); err != nil {
		return false, fmt.Errorf("递增版本号: %w", err)
	}
	return true, tx.Commit(ctx)
}

// UpdateWall 改一面墙的两个端点（或厚度）。
func (p *PGPlan) UpdateWall(ctx context.Context, id openapi_types.UUID, in WallInput) error {
	hh := householdPGUUID(ctx)
	tx, err := itemstore.BeginLayout(ctx, p.pool)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var exists pgtype.UUID
	if err := tx.QueryRow(ctx, `SELECT id FROM wall WHERE id = $1 AND household_id = $2`, pgtype.UUID{Bytes: id, Valid: true}, hh).Scan(&exists); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrWallNotFound
		}
		return err
	}

	firstX, firstY := in.AX, in.AY
	secondX, secondY := in.BX, in.BY
	aIsFirst := true
	if firstX > secondX || (firstX == secondX && firstY > secondY) {
		firstX, secondX = secondX, firstX
		firstY, secondY = secondY, firstY
		aIsFirst = false
	}

	a, err := upsertCornerTx(ctx, tx, hh, firstX, firstY)
	if err != nil {
		return err
	}
	b, err := upsertCornerTx(ctx, tx, hh, secondX, secondY)
	if err != nil {
		return err
	}
	if !aIsFirst {
		a, b = b, a
	}

	existing, err := getWallByPairAndArcTx(ctx, tx, hh, a, b, in.ArcExtent)
	switch {
	case err == nil:
		if existing.Bytes != id {
			return ErrWallConflict
		}
	case errors.Is(err, pgx.ErrNoRows):
	default:
		return err
	}

	if _, err := tx.Exec(ctx, `
		UPDATE wall SET a = $2, b = $3, thickness = $4, arc_extent = $5
		WHERE id = $1 AND household_id = $6
	`, pgtype.UUID{Bytes: id, Valid: true}, a, b, in.Thickness, in.ArcExtent, hh); err != nil {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "23505" {
			return ErrWallConflict
		}
		return err
	}
	if err := deleteOrphanCornersTx(ctx, tx, hh); err != nil {
		return err
	}
	q := p.queries.WithTx(tx)
	if err := repositionWallItems(ctx, q, id, in); err != nil {
		return fmt.Errorf("重算挂墙物品: %w", err)
	}
	if err := clampWallOpenings(ctx, q, id, in); err != nil {
		return fmt.Errorf("夹紧墙上的开口: %w", err)
	}
	if _, err := geometryChanged(ctx, tx, hh); err != nil {
		return fmt.Errorf("递增版本号: %w", err)
	}
	return tx.Commit(ctx)
}

func (p *PGPlan) LoadRoomNames(ctx context.Context) ([]RoomName, error) {
	hh := householdPGUUID(ctx)
	rows, err := p.pool.Query(ctx, `SELECT polygon_hash, name, kind FROM room_name WHERE household_id = $1 ORDER BY polygon_hash`, hh)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]RoomName, 0)
	for rows.Next() {
		var r RoomName
		if err := rows.Scan(&r.Hash, &r.Name, &r.Kind); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// DeleteWall 删墙并返回受影响行数；0 表示没有这面墙。
func (p *PGPlan) DeleteWall(ctx context.Context, id openapi_types.UUID) (int64, error) {
	hh := householdPGUUID(ctx)
	tx, err := itemstore.BeginLayout(ctx, p.pool)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	tag, err := tx.Exec(ctx, `DELETE FROM wall WHERE id = $1 AND household_id = $2`, pgUUID(id), hh)
	if err != nil {
		return 0, err
	}
	if err := deleteOrphanCornersTx(ctx, tx, hh); err != nil {
		return 0, err
	}
	if tag.RowsAffected() > 0 {
		if _, err := geometryChanged(ctx, tx, hh); err != nil {
			return 0, fmt.Errorf("递增版本号: %w", err)
		}
	}
	return tag.RowsAffected(), tx.Commit(ctx)
}

// LoadVersion 读当前家庭平面图版本号。
func (p *PGPlan) LoadVersion(ctx context.Context) (int64, error) {
	hh := householdPGUUID(ctx)
	var v int64
	err := p.pool.QueryRow(ctx, `SELECT version FROM plan_meta WHERE household_id = $1`, hh).Scan(&v)
	if errors.Is(err, pgx.ErrNoRows) {
		return 1, nil
	}
	return v, err
}

// ReplacePlan 按 id 对齐地整份替换当前家庭的墙列表，并在同一事务里把版本号 +1。
func (p *PGPlan) ReplacePlan(ctx context.Context, version int64, walls []WallSnapshot) error {
	hh := householdPGUUID(ctx)
	tx, err := itemstore.BeginLayout(ctx, p.pool)
	if err != nil {
		return fmt.Errorf("开启事务: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `
		INSERT INTO plan_meta (id, household_id, version, updated_at)
		VALUES (1, $1, 1, now())
		ON CONFLICT (household_id) DO NOTHING
	`, hh); err != nil {
		return fmt.Errorf("初始化版本号: %w", err)
	}

	var current int64
	if err := tx.QueryRow(ctx, `SELECT version FROM plan_meta WHERE household_id = $1 FOR UPDATE`, hh).Scan(&current); err != nil {
		return fmt.Errorf("读取版本号: %w", err)
	}
	if current != version {
		return ErrPlanConflict
	}

	type plannedWall struct {
		id        *string
		a, b      pgtype.UUID
		thickness float64
		arc       float64
	}
	planned := make([]plannedWall, 0, len(walls))
	for _, w := range walls {
		aID, err := upsertCornerTx(ctx, tx, hh, w.AX, w.AY)
		if err != nil {
			return fmt.Errorf("写入端点: %w", err)
		}
		bID, err := upsertCornerTx(ctx, tx, hh, w.BX, w.BY)
		if err != nil {
			return fmt.Errorf("写入端点: %w", err)
		}
		planned = append(planned, plannedWall{id: w.ID, a: aID, b: bID, thickness: w.Thickness, arc: w.ArcExtent})
	}

	existingRows, err := tx.Query(ctx, `SELECT id FROM wall WHERE household_id = $1`, hh)
	if err != nil {
		return fmt.Errorf("列出墙: %w", err)
	}
	var existing []pgtype.UUID
	for existingRows.Next() {
		var id pgtype.UUID
		if err := existingRows.Scan(&id); err != nil {
			existingRows.Close()
			return fmt.Errorf("列出墙: %w", err)
		}
		existing = append(existing, id)
	}
	existingRows.Close()
	if err := existingRows.Err(); err != nil {
		return fmt.Errorf("列出墙: %w", err)
	}

	keep := make(map[string]bool, len(planned))
	for _, w := range planned {
		if w.id != nil {
			keep[*w.id] = true
		}
	}
	for _, id := range existing {
		key := uuidString(id)
		if keep[key] {
			continue
		}
		if _, err := tx.Exec(ctx, `DELETE FROM wall WHERE id = $1 AND household_id = $2`, id, hh); err != nil {
			return fmt.Errorf("删除多余墙: %w", err)
		}
	}

	for _, w := range planned {
		if w.id == nil {
			if _, err := tx.Exec(ctx, `
				INSERT INTO wall (household_id, a, b, thickness, arc_extent)
				VALUES ($1, $2, $3, $4, $5)
			`, hh, w.a, w.b, w.thickness, w.arc); err != nil {
				return fmt.Errorf("插入墙: %w", err)
			}
			continue
		}
		id, err := parseUUID(*w.id)
		if err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `
			UPDATE wall SET a = $2, b = $3, thickness = $4, arc_extent = $5
			WHERE id = $1 AND household_id = $6
		`, id, w.a, w.b, w.thickness, w.arc, hh)
		if err != nil {
			return fmt.Errorf("更新墙: %w", err)
		}
		if tag.RowsAffected() == 0 {
			if _, err := tx.Exec(ctx, `
				INSERT INTO wall (id, household_id, a, b, thickness, arc_extent)
				VALUES ($1, $2, $3, $4, $5, $6)
			`, id, hh, w.a, w.b, w.thickness, w.arc); err != nil {
				return fmt.Errorf("补插墙: %w", err)
			}
		}
	}

	if err := deleteOrphanCornersTx(ctx, tx, hh); err != nil {
		return fmt.Errorf("清理孤立端点: %w", err)
	}
	if _, err := geometryChanged(ctx, tx, hh); err != nil {
		return fmt.Errorf("递增版本号: %w", err)
	}
	return tx.Commit(ctx)
}

func uuidString(id pgtype.UUID) string {
	u := apiUUID(id)
	return u.String()
}

func parseUUID(raw string) (pgtype.UUID, error) {
	var u openapi_types.UUID
	if err := u.UnmarshalText([]byte(raw)); err != nil {
		return pgtype.UUID{}, fmt.Errorf("无效的墙 id %q: %w", raw, err)
	}
	return pgUUID(u), nil
}

// UpsertRoomName 只写当前家庭的名字与用途。
func (p *PGPlan) UpsertRoomName(ctx context.Context, hash, name, kind string) error {
	hh := householdPGUUID(ctx)
	_, err := itemstore.ExecLayout(ctx, p.pool, `
		INSERT INTO room_name (household_id, polygon_hash, name, kind)
		VALUES ($1, $2, $3, $4)
		ON CONFLICT (household_id, polygon_hash)
		DO UPDATE SET name = EXCLUDED.name, kind = EXCLUDED.kind
	`, hh, hash, name, kind)
	return err
}

// DeleteRoomName 清掉当前家庭某个哈希上的名字。
func (p *PGPlan) DeleteRoomName(ctx context.Context, hash string) (int64, error) {
	hh := householdPGUUID(ctx)
	tag, err := itemstore.ExecLayout(ctx, p.pool, `WITH unassign AS (
 UPDATE item SET room_hash=NULL,updated_at=now() WHERE household_id=$1 AND room_hash=$2
 ) DELETE FROM room_name WHERE household_id = $1 AND polygon_hash = $2`, hh, hash)
	if err != nil {
		return 0, err
	}
	return tag.RowsAffected(), nil
}

// LoadOpenings 读当前家庭全部门窗。
func (p *PGPlan) LoadOpenings(ctx context.Context) ([]PlanOpening, error) {
	hh := householdPGUUID(ctx)
	rows, err := p.pool.Query(ctx, `
		SELECT o.id, o.wall_id, o.kind, o."offset", o.width, o.height, o.sill
		FROM opening o
		JOIN wall w ON w.id = o.wall_id
		WHERE w.household_id = $1
		ORDER BY o.wall_id, o."offset", o.id
	`, hh)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]PlanOpening, 0)
	for rows.Next() {
		var id, wallID pgtype.UUID
		var kind string
		var offset, width, height, sill float64
		if err := rows.Scan(&id, &wallID, &kind, &offset, &width, &height, &sill); err != nil {
			return nil, err
		}
		out = append(out, PlanOpening{
			ID:     apiUUID(id),
			WallID: apiUUID(wallID),
			Kind:   kind,
			Offset: offset,
			Width:  width,
			Height: height,
			Sill:   sill,
		})
	}
	return out, rows.Err()
}

// GetWall 读当前家庭单面墙的端点坐标。
func (p *PGPlan) GetWall(ctx context.Context, id openapi_types.UUID) (PlanWall, error) {
	hh := householdPGUUID(ctx)
	var wid, a, b pgtype.UUID
	var ax, ay, bx, by, thickness, arc float64
	err := p.pool.QueryRow(ctx, `
		SELECT w.id, w.a, w.b, ca.x, ca.y, cb.x, cb.y, w.thickness, w.arc_extent
		FROM wall w
		JOIN corner ca ON ca.id = w.a
		JOIN corner cb ON cb.id = w.b
		WHERE w.id = $1 AND w.household_id = $2
	`, pgtype.UUID{Bytes: id, Valid: true}, hh).Scan(&wid, &a, &b, &ax, &ay, &bx, &by, &thickness, &arc)
	if errors.Is(err, pgx.ErrNoRows) {
		return PlanWall{}, ErrWallNotFound
	}
	if err != nil {
		return PlanWall{}, err
	}
	return PlanWall{
		ID:        apiUUID(wid),
		AID:       apiUUID(a),
		BID:       apiUUID(b),
		AX:        ax,
		AY:        ay,
		BX:        bx,
		BY:        by,
		Thickness: thickness,
		ArcExtent: arc,
	}, nil
}

// CreateOpening 校验「开口在墙内」后插入；默认值按类型给：门 210/0，窗 120/90。
func (p *PGPlan) CreateOpening(ctx context.Context, in OpeningInput) (openapi_types.UUID, error) {
	hh := householdPGUUID(ctx)
	wall, err := p.GetWall(ctx, in.WallID)
	if err != nil {
		return openapi_types.UUID{}, err
	}
	if math.Abs(wall.ArcExtent) >= 0.5 {
		return openapi_types.UUID{}, ErrArcWall
	}
	length := math.Hypot(wall.BX-wall.AX, wall.BY-wall.AY)
	if in.Offset < 0 || in.Width <= 0 || in.Offset+in.Width > length+0.5 {
		return openapi_types.UUID{}, ErrOpeningTooWide
	}
	height, sill := 210.0, 0.0
	if in.Kind == "window" {
		height, sill = 120, 90
	}
	if in.Height != nil {
		height = *in.Height
	}
	if in.Sill != nil {
		sill = *in.Sill
	}

	tx, err := itemstore.BeginLayout(ctx, p.pool)
	if err != nil {
		return openapi_types.UUID{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := p.queries.WithTx(tx)

	id, err := q.InsertOpening(ctx, storegen.InsertOpeningParams{
		WallID: pgtype.UUID{Bytes: in.WallID, Valid: true},
		Kind:   in.Kind,
		Offset: in.Offset,
		Width:  in.Width,
		Height: height,
		Sill:   sill,
	})
	if err != nil {
		return openapi_types.UUID{}, err
	}
	if _, err := bumpPlanVersionTx(ctx, tx, hh); err != nil {
		return openapi_types.UUID{}, fmt.Errorf("递增版本号: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return openapi_types.UUID{}, err
	}
	return apiUUID(id), nil
}

// UpdateOpening 逐字段合并后再校验一次，越界直接拒绝。
func (p *PGPlan) UpdateOpening(ctx context.Context, id openapi_types.UUID, in OpeningPatchInput) error {
	hh := householdPGUUID(ctx)
	existing, err := p.queries.GetOpening(ctx, pgtype.UUID{Bytes: id, Valid: true})
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrOpeningNotFound
	}
	if err != nil {
		return err
	}
	wall, err := p.GetWall(ctx, apiUUID(existing.WallID))
	if err != nil {
		if errors.Is(err, ErrWallNotFound) {
			return ErrOpeningNotFound
		}
		return err
	}
	offset, width, height, sill := existing.Offset, existing.Width, existing.Height, existing.Sill
	if in.OffsetSet {
		offset = in.Offset
	}
	if in.WidthSet {
		width = in.Width
	}
	if in.HeightSet {
		height = in.Height
	}
	if in.SillSet {
		sill = in.Sill
	}
	length := math.Hypot(wall.BX-wall.AX, wall.BY-wall.AY)
	if offset < 0 || width <= 0 || offset+width > length+0.5 {
		return ErrOpeningTooWide
	}

	tx, err := itemstore.BeginLayout(ctx, p.pool)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := p.queries.WithTx(tx)
	if _, err := q.UpdateOpening(ctx, storegen.UpdateOpeningParams{
		ID:     pgtype.UUID{Bytes: id, Valid: true},
		Offset: offset,
		Width:  width,
		Height: height,
		Sill:   sill,
	}); err != nil {
		return err
	}
	if _, err := bumpPlanVersionTx(ctx, tx, hh); err != nil {
		return fmt.Errorf("递增版本号: %w", err)
	}
	return tx.Commit(ctx)
}

// DeleteOpening 幂等删除当前家庭的门窗；真的删掉了才 +1 版本号。
func (p *PGPlan) DeleteOpening(ctx context.Context, id openapi_types.UUID) (int64, error) {
	hh := householdPGUUID(ctx)
	tx, err := itemstore.BeginLayout(ctx, p.pool)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	tag, err := tx.Exec(ctx, `
		DELETE FROM opening o
		USING wall w
		WHERE o.id = $1 AND o.wall_id = w.id AND w.household_id = $2
	`, pgtype.UUID{Bytes: id, Valid: true}, hh)
	if err != nil {
		return 0, err
	}
	rows := tag.RowsAffected()
	if rows > 0 {
		if _, err := bumpPlanVersionTx(ctx, tx, hh); err != nil {
			return 0, fmt.Errorf("递增版本号: %w", err)
		}
	}
	return rows, tx.Commit(ctx)
}

func repositionWallItems(ctx context.Context, q *storegen.Queries, wallID openapi_types.UUID, in WallInput) error {
	items, err := q.ListItemsOnWall(ctx, pgtype.UUID{Bytes: wallID, Valid: true})
	if err != nil {
		return err
	}
	wall := PlanWall{AX: in.AX, AY: in.AY, BX: in.BX, BY: in.BY}
	for _, it := range items {
		offset := 0.0
		if it.WallOffset.Valid {
			offset = it.WallOffset.Float64
		}
		x, y, rotation, clamped := placeOnWall(wall, offset, it.DefaultWidth)
		if err := q.UpdateItemPlacement(ctx, storegen.UpdateItemPlacementParams{
			ID:         it.ID,
			X:          x,
			Y:          y,
			Rotation:   rotation,
			WallOffset: pgtype.Float8{Float64: clamped, Valid: true},
		}); err != nil {
			return err
		}
	}
	return nil
}

func clampWallOpenings(ctx context.Context, q *storegen.Queries, wallID openapi_types.UUID, in WallInput) error {
	rows, err := q.ListOpeningsOnWall(ctx, pgtype.UUID{Bytes: wallID, Valid: true})
	if err != nil {
		return err
	}
	length := math.Hypot(in.BX-in.AX, in.BY-in.AY)
	for _, row := range rows {
		maxOffset := math.Max(0, length-row.Width)
		if row.Offset <= maxOffset {
			continue
		}
		if err := q.UpdateOpeningOffset(ctx, storegen.UpdateOpeningOffsetParams{
			ID: row.ID, Offset: maxOffset,
		}); err != nil {
			return err
		}
	}
	return nil
}

// LoadUnderlay 读当前家庭底图元数据；没有底图返回 nil, nil。
func (p *PGPlan) LoadUnderlay(ctx context.Context) (*PlanUnderlay, error) {
	hh := householdPGUUID(ctx)
	var out PlanUnderlay
	var widthPx, heightPx, rot int32
	var updatedAt pgtype.Timestamptz
	err := p.pool.QueryRow(ctx, `
		SELECT content_type, width_px, height_px, sha256, cm_per_px,
		       offset_x_cm, offset_y_cm, rotation_deg, opacity, visible, updated_at
		FROM plan_underlay
		WHERE household_id = $1
	`, hh).Scan(
		&out.ContentType, &widthPx, &heightPx, &out.Sha256, &out.CmPerPx,
		&out.OffsetXCm, &out.OffsetYCm, &rot, &out.Opacity, &out.Visible, &updatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return nil, err
	}
	out.WidthPx = int(widthPx)
	out.HeightPx = int(heightPx)
	out.RotationDeg = int(rot)
	out.UpdatedAt = updatedAt.Time
	return &out, nil
}

// LoadUnderlayImage 单独取当前家庭底图字节。
func (p *PGPlan) LoadUnderlayImage(ctx context.Context) (string, []byte, string, error) {
	hh := householdPGUUID(ctx)
	var ct, sha string
	var data []byte
	err := p.pool.QueryRow(ctx, `
		SELECT content_type, bytes, sha256
		FROM plan_underlay
		WHERE household_id = $1
	`, hh).Scan(&ct, &data, &sha)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return "", nil, "", nil
		}
		return "", nil, "", err
	}
	return ct, data, sha, nil
}

// SaveUnderlay 整张替换当前家庭底图。
func (p *PGPlan) SaveUnderlay(ctx context.Context, in UnderlayUpload) error {
	hh := householdPGUUID(ctx)
	_, err := itemstore.ExecLayout(ctx, p.pool, `
		INSERT INTO plan_underlay (
			id, household_id, content_type, width_px, height_px, bytes, sha256,
			cm_per_px, offset_x_cm, offset_y_cm, rotation_deg, opacity, visible, updated_at
		) VALUES (true, $1, $2, $3, $4, $5, $6, $7, $8, $9, 0, 0.45, true, now())
		ON CONFLICT (household_id) DO UPDATE SET
			content_type = EXCLUDED.content_type,
			width_px     = EXCLUDED.width_px,
			height_px    = EXCLUDED.height_px,
			bytes        = EXCLUDED.bytes,
			sha256       = EXCLUDED.sha256,
			cm_per_px    = EXCLUDED.cm_per_px,
			offset_x_cm  = EXCLUDED.offset_x_cm,
			offset_y_cm  = EXCLUDED.offset_y_cm,
			rotation_deg = 0,
			opacity      = 0.45,
			visible      = true,
			updated_at   = now()
	`, hh, in.ContentType, int32(in.WidthPx), int32(in.HeightPx), in.Bytes, in.Sha256, in.CmPerPx, in.OffsetXCm, in.OffsetYCm)
	return err
}

// UpdateUnderlayMeta 合并更新当前家庭底图参数。
func (p *PGPlan) UpdateUnderlayMeta(ctx context.Context, patch UnderlayMetaPatch) (*PlanUnderlay, error) {
	hh := householdPGUUID(ctx)
	var cmPerPx, offsetX, offsetY, opacity pgtype.Float8
	var rot pgtype.Int4
	var visible pgtype.Bool
	if patch.CmPerPx != nil {
		cmPerPx = pgtype.Float8{Float64: *patch.CmPerPx, Valid: true}
	}
	if patch.OffsetXCm != nil {
		offsetX = pgtype.Float8{Float64: *patch.OffsetXCm, Valid: true}
	}
	if patch.OffsetYCm != nil {
		offsetY = pgtype.Float8{Float64: *patch.OffsetYCm, Valid: true}
	}
	if patch.RotationDeg != nil {
		rot = pgtype.Int4{Int32: int32(*patch.RotationDeg), Valid: true}
	}
	if patch.Opacity != nil {
		opacity = pgtype.Float8{Float64: *patch.Opacity, Valid: true}
	}
	if patch.Visible != nil {
		visible = pgtype.Bool{Bool: *patch.Visible, Valid: true}
	}
	var out PlanUnderlay
	var widthPx, heightPx, rotOut int32
	var updatedAt pgtype.Timestamptz
	tx, err := itemstore.BeginLayout(ctx, p.pool)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	err = tx.QueryRow(ctx, `
		UPDATE plan_underlay
		SET cm_per_px    = COALESCE($2, cm_per_px),
		    offset_x_cm  = COALESCE($3, offset_x_cm),
		    offset_y_cm  = COALESCE($4, offset_y_cm),
		    rotation_deg = COALESCE($5, rotation_deg),
		    opacity      = COALESCE($6, opacity),
		    visible      = COALESCE($7, visible),
		    updated_at   = now()
		WHERE household_id = $1
		RETURNING content_type, width_px, height_px, sha256, cm_per_px,
		          offset_x_cm, offset_y_cm, rotation_deg, opacity, visible, updated_at
	`, hh, cmPerPx, offsetX, offsetY, rot, opacity, visible).Scan(
		&out.ContentType, &widthPx, &heightPx, &out.Sha256, &out.CmPerPx,
		&out.OffsetXCm, &out.OffsetYCm, &rotOut, &out.Opacity, &out.Visible, &updatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrUnderlayMissing
	}
	if err != nil {
		return nil, err
	}
	out.WidthPx = int(widthPx)
	out.HeightPx = int(heightPx)
	out.RotationDeg = int(rotOut)
	out.UpdatedAt = updatedAt.Time
	return &out, tx.Commit(ctx)
}

// DeleteUnderlay 删掉当前家庭的底图。
func (p *PGPlan) DeleteUnderlay(ctx context.Context) (int64, error) {
	hh := householdPGUUID(ctx)
	tag, err := itemstore.ExecLayout(ctx, p.pool, `DELETE FROM plan_underlay WHERE household_id = $1`, hh)
	if err != nil {
		return 0, err
	}
	return tag.RowsAffected(), nil
}
