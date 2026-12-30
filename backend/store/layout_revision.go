package store

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type layoutCheckKey struct{}

// LayoutCheck belongs to a single synchronous HTTP write. The storage boundary
// records a mismatch here so a wall, item, import or image handler always gets
// the same HTTP conflict, even if its own error mapping predates revisions.
type LayoutCheck struct {
	household uuid.UUID
	expected  int64
	next      int64
	conflict  bool
}

func WithLayoutRevision(ctx context.Context, revision int64) (context.Context, *LayoutCheck) {
	check := &LayoutCheck{household: HouseholdFrom(ctx), expected: revision, next: revision}
	return context.WithValue(ctx, layoutCheckKey{}, check), check
}

func (c *LayoutCheck) Conflict() bool     { return c.conflict }
func (c *LayoutCheck) Revision() int64    { return c.next }
func (s *LayoutSnapshot) Revision() int64 { return s.revision }

func LayoutRevision(ctx context.Context, pool *pgxpool.Pool) (int64, error) {
	var v int64
	err := pool.QueryRow(ctx, "SELECT COALESCE((SELECT layout_revision FROM plan_meta WHERE household_id=$1),0)", HouseholdFrom(ctx)).Scan(&v)
	return v, err
}

// ClaimCheckedLayout joins a page edit to an existing transaction that must
// also consume its approval. Require the middleware's revision and roll back
// the whole transaction on error. Do not open a second layout transaction.
func ClaimCheckedLayout(ctx context.Context, tx pgx.Tx) error {
	if check, _ := ctx.Value(layoutCheckKey{}).(*LayoutCheck); check == nil {
		return ErrLayoutChanged
	}
	return claimLayout(ctx, tx)
}

// Claim the revision and the household row lock in one statement, before
// mutating geometry or item rows. The caller rolls the transaction back on
// mismatch, and ordinary failed writes never publish a new revision either.
func claimLayout(ctx context.Context, tx pgx.Tx) error {
	hh := HouseholdFrom(ctx)
	var v int64
	err := tx.QueryRow(ctx, `INSERT INTO plan_meta(id,household_id,version,layout_revision)
 VALUES(1,$1,1,1) ON CONFLICT(household_id) DO UPDATE
 SET layout_revision=plan_meta.layout_revision+1 RETURNING layout_revision`, hh).Scan(&v)
	if err != nil {
		return err
	}
	if check, _ := ctx.Value(layoutCheckKey{}).(*LayoutCheck); check != nil {
		if check.household != hh || v != check.expected+1 {
			check.conflict = true
			return ErrLayoutChanged
		}
		check.next = v
	}
	return nil
}

type batchKey struct{}
type itemBatch struct {
	pool      *pgxpool.Pool
	tx        pgx.Tx
	household uuid.UUID
}

// An import uses one connection and one layout revision. Each row still gets
// its own savepoint so validation failures can be reported individually.
func (s *Items) BeginBatch(ctx context.Context) (context.Context, pgx.Tx, error) {
	tx, err := BeginLayout(ctx, s.pool)
	if err != nil {
		return ctx, nil, err
	}
	return context.WithValue(ctx, batchKey{}, itemBatch{s.pool, tx, HouseholdFrom(ctx)}), tx, nil
}

func batchTx(ctx context.Context, pool *pgxpool.Pool) pgx.Tx {
	b, ok := ctx.Value(batchKey{}).(itemBatch)
	if ok && b.pool == pool && b.household == HouseholdFrom(ctx) {
		return b.tx
	}
	return nil
}
