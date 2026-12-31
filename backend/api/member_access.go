package api

import (
	"context"
	"crypto/sha256"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
	store "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

// A temporary invitation is consumed by the same transaction that binds the
// member. Rolling back a failed binding leaves the invitation usable.
func (a *PGAccounts) bind(ctx context.Context, userID uuid.UUID, token string) (Account, error) {
	tx, err := a.pool.Begin(ctx)
	if err != nil {
		return Account{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	var hh uuid.UUID
	grant := store.AccessPolicy{Grants: []store.Grant{}}
	if strings.HasPrefix(token, "GUEST-") {
		digest := sha256.Sum256([]byte(token))
		err = tx.QueryRow(ctx, `DELETE FROM guest_invite WHERE token_hash=$1 AND NOT panel AND expires_at>now()
          RETURNING household_id,access_policy`, digest[:]).Scan(&hh, &grant)
		if err == nil && (!grant.Restricted || grant.ExpiresAt == nil || grant.Expired(time.Now())) {
			return Account{}, ErrInvalidInviteToken
		}
	} else {
		err = tx.QueryRow(ctx, `SELECT id FROM household WHERE invite_token=$1 FOR SHARE`, token).Scan(&hh)
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return Account{}, ErrInvalidInviteToken
	}
	if err != nil {
		return Account{}, err
	}
	if a.blockDemo && hh == store.DefaultHouseholdID {
		return Account{}, ErrInvalidInviteToken
	}
	if err = resolveGrants(ctx, tx, hh, &grant); err != nil {
		return Account{}, ErrInvalidInviteToken
	}
	tag, err := tx.Exec(ctx, `UPDATE app_user SET household_id=$1,access_policy=$2,access_revision=access_revision+1
         WHERE id=$3 AND role='member' AND household_id IS NULL`, hh, grant, userID)
	if err != nil {
		return Account{}, err
	}
	if tag.RowsAffected() == 0 {
		return Account{}, ErrInvalidInviteToken
	}
	if err = auditAccess(ctx, tx, hh, userID, userID, "join"); err != nil {
		return Account{}, err
	}
	if err = tx.Commit(ctx); err != nil {
		return Account{}, err
	}
	return a.AccountByID(ctx, userID)
}

func auditAccess(ctx context.Context, tx pgx.Tx, hh, actor, target uuid.UUID, event string) error {
	_, err := tx.Exec(ctx, `INSERT INTO household_access_event(household_id,actor_id,member_id,event)
        VALUES($1,$2,NULLIF($3::uuid,'00000000-0000-0000-0000-000000000000'::uuid),$4)`, hh, actor, target, event)
	return err
}

// Resolve the room on the server even when the client sent a room hint.
// Lock only the selected household's devices until the new rule is saved.
func resolveGrants(ctx context.Context, tx pgx.Tx, hh uuid.UUID, p *store.AccessPolicy) error {
	if err := p.Validate(time.Now()); err != nil {
		return err
	}
	if len(p.Grants) == 0 {
		p.Grants = []store.Grant{}
		return nil
	}
	ids := make([]uuid.UUID, len(p.Grants))
	for i, g := range p.Grants {
		ids[i] = g.ItemID
	}
	rows, err := tx.Query(ctx, `SELECT id,room_hash,type_key FROM item WHERE household_id=$1
        AND id=ANY($2::uuid[]) AND COALESCE(room_hash,'')<>'' ORDER BY id FOR SHARE`, hh, ids)
	if err != nil {
		return err
	}
	defer rows.Close()
	assigned := make(map[uuid.UUID]string, len(ids))
	locked := make(map[uuid.UUID]bool)
	for rows.Next() {
		var id uuid.UUID
		var room, key string
		if err = rows.Scan(&id, &room, &key); err != nil {
			return err
		}
		assigned[id] = room
		locked[id] = key == "smart_lock" || key == "smart_plug"
	}
	if err = rows.Err(); err != nil {
		return err
	}
	for i, g := range p.Grants {
		room, ok := assigned[g.ItemID]
		if !ok || g.RoomHash != "" && g.RoomHash != room {
			return errors.New("设备归属已变更或尚未分配，请刷新后重选")
		}
		if locked[g.ItemID] && g.Control {
			return errors.New("门锁与插座仅支持管理员手动操作")
		}
		p.Grants[i].RoomHash = room
	}
	return nil
}

func (s *Server) accessWrite(w http.ResponseWriter, r *http.Request, kind string) {
	a, ok := AccountFrom(r.Context())
	if !ok || a.HouseholdID == nil || s.db() == nil {
		writeError(w, 403, gen.FORBIDDEN, "本次操作需要有效的家庭身份")
		return
	}
	if kind != "leave" && !requireAdmin(w, r) {
		return
	}
	if kind == "leave" && a.Role != "member" {
		writeError(w, 409, gen.CONFLICT, "请先移交家庭管理权")
		return
	}
	var target uuid.UUID
	var err error
	switch kind {
	case "leave":
		target = uuid.UUID(a.ID)
	case "invite":
	default:
		target, err = uuid.Parse(chi.URLParam(r, "id"))
		if err != nil || target == uuid.UUID(a.ID) {
			writeError(w, 400, gen.VALIDATIONFAILED, "请选择本家庭的其他成员")
			return
		}
	}
	var p store.AccessPolicy
	if kind == "policy" || kind == "invite" {
		r.Body = http.MaxBytesReader(w, r.Body, 64*1024)
		if !decodeJSONBody(w, r, &p) {
			return
		}
		if err := p.Validate(time.Now()); err != nil {
			writeError(w, 400, gen.VALIDATIONFAILED, err.Error())
			return
		}
		if kind == "invite" && (!p.Restricted || p.ExpiresAt == nil || p.ExpiresAt.After(time.Now().Add(30*24*time.Hour))) {
			writeError(w, 400, gen.VALIDATIONFAILED, "临时访问必须限制设备并在 30 天内到期")
			return
		}
	}
	ctx := r.Context()
	hh := *a.HouseholdID
	fail := func() { writeError(w, 503, gen.INTERNAL, "家庭授权更新未完成，请刷新重试") }
	tx, err := s.db().Begin(ctx)
	if err != nil {
		fail()
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	// Serialize membership changes with token rotation. Verify the actor
	// again under the lock so two simultaneous handoffs cannot both succeed.
	var okAdmin bool
	if err = tx.QueryRow(ctx, "SELECT true FROM household WHERE id=$1 FOR UPDATE", hh).Scan(&okAdmin); err != nil {
		fail()
		return
	}
	if err = tx.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM app_user WHERE id=$1 AND household_id=$2 AND role=$3 AND access_revision::text=$4)", a.ID, hh, a.Role, a.AccessRevision).Scan(&okAdmin); err != nil || !okAdmin {
		writeError(w, 403, gen.FORBIDDEN, "权限已变化，请刷新")
		return
	}
	switch kind {
	case "policy", "invite":
		if err := resolveGrants(ctx, tx, hh, &p); err != nil {
			writeError(w, 400, gen.VALIDATIONFAILED, "只可授权本户已分配的物品，门锁与插座只可查看")
			return
		}
	}
	token := ""
	if kind == "invite" {
		token = "GUEST-" + strings.ToUpper(uuid.NewString())
		digest := sha256.Sum256([]byte(token))
		_, err = tx.Exec(ctx, `INSERT INTO guest_invite(token_hash,household_id,access_policy,expires_at)
           VALUES($1,$2,$3,$4)`, digest[:], hh, p, *p.ExpiresAt)
		if err != nil {
			fail()
			return
		}
	} else {
		var panel bool
		err = tx.QueryRow(ctx, `SELECT panel FROM app_user WHERE household_id=$1 AND id=$2 AND role='member' FOR UPDATE`, hh, target).Scan(&panel)
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, 404, gen.NOTFOUND, "成员不存在")
			return
		}
		if err != nil {
			fail()
			return
		}
		if panel && kind != "remove" {
			writeError(w, 409, gen.CONFLICT, "共享屏只可撤销，请重新授权一块屏幕")
			return
		}
		switch kind {
		case "policy":
			_, err = tx.Exec(ctx, `UPDATE app_user SET access_policy=$2,access_revision=access_revision+1 WHERE id=$1`, target, p)
		case "leave", "remove":
			if panel {
				_, err = tx.Exec(ctx, "DELETE FROM app_user WHERE id=$1 AND panel", target)
			} else {
				_, err = tx.Exec(ctx, `UPDATE app_user SET household_id=NULL,access_policy=DEFAULT,access_revision=access_revision+1 WHERE id=$1`, target)
			}
		case "transfer":
			var restricted bool
			err = tx.QueryRow(ctx, "SELECT (access_policy->>'restricted')::boolean FROM app_user WHERE id=$1", target).Scan(&restricted)
			if err != nil || restricted {
				writeError(w, 409, gen.CONFLICT, "只能向正式且未受限的成员移交管理权")
				return
			}
			_, err = tx.Exec(ctx, `UPDATE app_user SET role=CASE WHEN id=$1 THEN 'admin' ELSE 'member' END,
                access_revision=access_revision+1 WHERE id IN ($1,$2) AND household_id=$3`, target, a.ID, hh)
			if err == nil {
				_, err = tx.Exec(ctx, `DELETE FROM login_session WHERE user_id=$1`, a.ID)
			}
		}
		if err != nil {
			fail()
			return
		}
		if kind != "policy" && !panel {
			if _, err = tx.Exec(ctx, `DELETE FROM login_session WHERE user_id=$1`, target); err != nil {
				fail()
				return
			}
			if _, err = tx.Exec(ctx, "UPDATE household SET invite_token=$1 WHERE id=$2", store.GenerateInviteToken(), hh); err != nil {
				fail()
				return
			}
			if _, err = tx.Exec(ctx, "DELETE FROM guest_invite WHERE household_id=$1", hh); err != nil {
				fail()
				return
			}
		}
	}
	if err = auditAccess(ctx, tx, hh, uuid.UUID(a.ID), target, kind); err != nil {
		fail()
		return
	}
	if err = tx.Commit(ctx); err != nil {
		fail()
		return
	}
	switch kind {
	case "invite":
		writeJSON(w, 201, map[string]any{"inviteToken": token, "expiresAt": p.ExpiresAt})
	case "policy":
		writeJSON(w, 200, map[string]any{"policy": p})
	case "transfer", "leave":
		s.clearSession(w)
	default:
		w.WriteHeader(http.StatusNoContent)
	}
}

func (s *Server) accessRoutes(r chi.Router) {
	for kind, path := range map[string]string{
		"policy":   "PUT /api/household/members/{id}/policy",
		"remove":   "DELETE /api/household/members/{id}",
		"transfer": "POST /api/household/members/{id}/transfer",
		"leave":    "POST /api/household/leave",
		"invite":   "POST /api/household/invites",
	} {
		method, route, _ := strings.Cut(path, " ")
		r.MethodFunc(method, route, func(w http.ResponseWriter, r *http.Request) { s.accessWrite(w, r, kind) })
	}
}
