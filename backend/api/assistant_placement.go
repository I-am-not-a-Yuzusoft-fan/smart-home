package api

import (
	"context"
	"errors"
	"net/http"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// The editor headers and plan revision are checked by trackEdits. Single
// object writes already use compare-and-swap on that revision. Load a
// consistent scene for validation without holding another connection while
// persisting the object. A changed plan will fail the write atomically.
func (s *Server) editorScene(w http.ResponseWriter, r *http.Request) *placementScene {
	acct, ok := AccountFrom(r.Context())
	if !ok || acct.HouseholdID == nil || acct.Role != "admin" || s.db() == nil {
		writeError(w, 403, gen.FORBIDDEN, "没有可编辑的家庭画布。")
		return nil
	}
	tx, err := s.db().BeginTx(r.Context(), pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err == nil {
		defer tx.Rollback(r.Context())
		a := agentRequest{ctx: r.Context(), tx: tx, home: *acct.HouseholdID}
		var scene *placementScene
		scene, err = a.placementScene()
		if err == nil {
			return scene
		}
	}
	explainPlacement(w, err)
	return nil
}

func explainPlacement(w http.ResponseWriter, err error) {
	var e *agentError
	if errors.As(err, &e) {
		writeError(w, e.status, e.code, e.message)
		return
	}
	writeError(w, 500, gen.INTERNAL, "暂时无法核对家具位置，未改动画布。")
}

// Check the whole footprint. Never authorise a room by its name or trust the
// room hash supplied by a language model. Store named rooms only.
func (p *placementScene) checkLanding(m furnitureMove, x, y float64, requested *string) (*string, error) {
	room, ok := p.room("", x, y)
	if !ok {
		return nil, agentInvalid("「" + m.Name + "」的落点在封闭房间外。")
	}
	label := p.layout.known[room.Hash].Name
	if requested != nil && *requested != "" && room.Hash != *requested {
		return nil, agentInvalid("「" + m.Name + "」的落点在指定房间外。")
	}
	if reason := p.blocker(m, x, y, nil); reason != "" {
		return nil, agentInvalid(spaceFailure(m, label, reason))
	}
	if label == "" {
		return nil, nil
	}
	return &room.Hash, nil
}

func (p *placementScene) addPosition(m furnitureMove, body gen.ItemInput) (float64, float64, *string, error) {
	x, y := m.FromX, m.FromY
	if spec := body.Placement; spec != nil {
		in := moveRequest{ItemID: m.ID, NearID: spec.NearId, OntoID: spec.OntoId}
		if body.RoomHash != nil {
			in.RoomHash = *body.RoomHash
		}
		if spec.AgainstWall != nil {
			in.AgainstWall = *spec.AgainstWall
		}
		if spec.OnFloor != nil {
			in.OnFloor = *spec.OnFloor
		}
		if spec.Relation != nil {
			in.Relation = *spec.Relation
		}
		if in.OntoID != nil {
			base, found := p.item(*in.OntoID)
			if !found {
				return 0, 0, nil, agentMissing()
			}
			if in.OnFloor || in.NearID != nil || in.Relation != "" || in.AgainstWall || !surface(base.TypeKey) || !tabletop(m.TypeKey) || base.box.Mount != "floor" || m.box.Mount != "floor" {
				return 0, 0, nil, agentInvalid("请将台灯放在现有茶几或书桌上，其他落地家具可放在桌子旁。")
			}
			x, y = base.FromX, base.FromY
		} else {
			if !in.valid() || in.NearID == nil && in.RoomHash == "" {
				return 0, 0, nil, agentInvalid("请指定要放入的房间或旁边的家具。")
			}
			var err error
			x, y, err = p.landing(m, in)
			if err != nil {
				return 0, 0, nil, err
			}
		}
	}
	hash, err := p.checkLanding(m, x, y, body.RoomHash)
	return x, y, hash, err
}

type checkEditorSelection struct{}

// Selection moves, rotations and copies must not provide a second route
// around the single-item constraints. Inspect the result inside the same
// transaction so one blocked object rolls back the entire selection.
func checkSelectionSpace(ctx context.Context, tx pgx.Tx, ids []uuid.UUID) error {
	a := agentRequest{ctx: ctx, tx: tx, home: uuid.UUID(householdPGUUID(ctx).Bytes)}
	p, err := a.placementScene()
	if err != nil {
		var problem *agentError
		if errors.As(err, &problem) {
			return selectionError(problem.message)
		}
		return err
	}
	for _, id := range ids {
		m, ok := p.item(id)
		if !ok {
			return ErrPlanConflict
		}
		if m.box.Mount == "wall" {
			continue
		}
		if _, err := p.checkLanding(m, m.FromX, m.FromY, nil); err != nil {
			return selectionError(err.Error())
		}
	}
	return nil
}
