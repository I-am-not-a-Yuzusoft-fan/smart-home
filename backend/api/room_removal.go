package api

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
)

// Names written by earlier releases, or a fresh rename/import, may not have
// wall IDs yet. Record them while the original ring is still recoverable.
// All callers hold the household's layout lock.
func beforeWallChange(ctx context.Context, tx pgx.Tx, hh pgtype.UUID) error {
	var haveWalls, missing bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM wall WHERE household_id=$1),
 EXISTS(SELECT 1 FROM room_name WHERE household_id=$1 AND boundary_wall_ids IS NULL)`, hh).Scan(&haveWalls, &missing); err != nil {
		return err
	}
	if !haveWalls {
		// Older releases could leave a label behind after removing every wall.
		// Clear that data before redrawing at the very same coordinates.
		_, err := tx.Exec(ctx, `WITH detached AS (
   UPDATE item SET room_hash=NULL,updated_at=now()
    WHERE household_id=$1 AND room_hash IS NOT NULL
  ) DELETE FROM room_name WHERE household_id=$1`, hh)
		return err
	}
	if !missing {
		return nil
	}
	g, err := planGeometryTx(ctx, tx)
	if err != nil {
		return err
	}
	var batch pgx.Batch
	g.recordBoundaries(&batch, hh, g.rings)
	if batch.Len() == 0 {
		return nil
	}
	return tx.SendBatch(ctx, &batch).Close()
}

func (g *planGeometry) recordBoundaries(batch *pgx.Batch, hh pgtype.UUID, rings []control.Ring) {
	for _, ring := range rings {
		ids := make([]uuid.UUID, len(ring.WallIndices))
		for i, index := range ring.WallIndices {
			ids[i] = g.walls[index].ID
		}
		batch.Queue(`UPDATE room_name SET boundary_wall_ids=$3::uuid[]
   WHERE household_id=$1 AND polygon_hash=$2 AND boundary_wall_ids IS DISTINCT FROM $3::uuid[]`, hh, ring.Hash, ids)
	}
}

// Removing a contour always detaches its items and invalidates grants. Preserve
// a label while one of its walls is still open for repair. Once only shared
// walls remain, remove that label, never a neighbour's or another home's.
// Undo restores the pre-edit snapshot, including room assignments and labels.
func geometryChanged(ctx context.Context, tx pgx.Tx, hh pgtype.UUID, removed ...uuid.UUID) (int64, error) {
	g, err := planGeometryTx(ctx, tx)
	if err != nil {
		return 0, err
	}
	rings, err := g.namedRings(ctx, tx)
	if err != nil {
		return 0, err
	}
	hashes := make([]string, 0, len(rings))
	for _, ring := range rings {
		hashes = append(hashes, ring.Hash)
	}
	var batch pgx.Batch
	batch.Queue(`UPDATE item SET room_hash=NULL,updated_at=now()
 WHERE household_id=$1 AND room_hash IS NOT NULL AND NOT (room_hash=ANY($2::text[]))`, hh, hashes)
	if len(removed) > 0 {
		batch.Queue(`DELETE FROM room_name WHERE household_id=$1 AND NOT (polygon_hash=ANY($2::text[]))
   AND ($3 OR (boundary_wall_ids && $4::uuid[] AND NOT (boundary_wall_ids && $5::uuid[])))`,
			hh, hashes, len(g.walls) == 0, removed, g.open)
	}
	g.recordBoundaries(&batch, hh, rings)
	if err = tx.SendBatch(ctx, &batch).Close(); err != nil {
		return 0, err
	}
	return bumpPlanVersionTx(ctx, tx, hh)
}
