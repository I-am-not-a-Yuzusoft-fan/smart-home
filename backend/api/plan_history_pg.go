package api

import (
	"context"
	"errors"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

type layoutSnapshot = store.LayoutSnapshot

type layoutStore interface {
	layoutRevision(context.Context) (int64, error)
	captureLayout(context.Context, *layoutSnapshot) (*layoutSnapshot, error)
	restoreLayout(context.Context, *layoutSnapshot, *layoutSnapshot) (*layoutSnapshot, error)
}

func (p *PGPlan) layoutRevision(ctx context.Context) (int64, error) {
	return store.LayoutRevision(ctx, p.pool)
}

func (p *PGPlan) captureLayout(ctx context.Context, previous *layoutSnapshot) (*layoutSnapshot, error) {
	return store.CaptureLayout(ctx, p.pool, previous)
}

func (p *PGPlan) restoreLayout(ctx context.Context, expected, target *layoutSnapshot) (*layoutSnapshot, error) {
	current, err := store.RestoreLayout(ctx, p.pool, expected, target)
	if errors.Is(err, store.ErrLayoutChanged) {
		return nil, ErrPlanConflict
	}
	return current, err
}
