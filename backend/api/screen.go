package api

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base32"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

// Panels use a new passwordless, expiring principal. They never inherit the
// administrator's cookie, device history, layout, chat or account identity.
type panelRequest struct {
	Items   []uuid.UUID `json:"items"`
	Minutes int         `json:"minutes"`
	Pair    bool        `json:"pair"`
	Control bool        `json:"control"`
}

const panelLamp = `i.type_key IN ('ceiling_light','lamp','desk_lamp','light_strip')
  AND t.driver='simulator' AND NOT (i.attrs ? 'binding') AND COALESCE(i.status,'normal')='normal'`

func checkPanel(ctx context.Context, tx pgx.Tx, hh uuid.UUID, p *store.AccessPolicy) bool {
	if !p.Restricted || p.ExpiresAt == nil || len(p.Grants) < 1 || len(p.Grants) > 12 || resolveGrants(ctx, tx, hh, p) != nil {
		return false
	}
	ids := make([]uuid.UUID, 0, len(p.Grants))
	for _, g := range p.Grants {
		if len(g.Capabilities) != 1 || g.Capabilities[0] != "on" {
			return false
		}
		ids = append(ids, g.ItemID)
	}
	var count int
	err := tx.QueryRow(ctx, `SELECT count(*) FROM item i JOIN item_type t ON t.key=i.type_key
        JOIN room_name rn ON rn.household_id=i.household_id AND rn.polygon_hash=i.room_hash
        WHERE i.id=ANY($1::uuid[]) AND i.household_id=$2 AND `+panelLamp, ids, hh).Scan(&count)
	return err == nil && count == len(ids)
}

func panelFailure(w http.ResponseWriter) {
	writeError(w, 503, gen.INTERNAL, "无法确认共享屏状态，请重新核验登录身份")
}

func (s *Server) createPanel(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	a, ok := AccountFrom(ctx)
	sid, _ := ctx.Value(sessionKey{}).(string)
	if !ok || a.HouseholdID == nil || a.Role != "admin" || a.Policy.Restricted || s.db() == nil || sid == "" {
		writeError(w, 403, gen.FORBIDDEN, "仅家庭管理员可以授权共享屏")
		return
	}
	var body panelRequest
	if !decodeJSONBody(w, r, &body) {
		return
	}
	if body.Pair && body.Control {
		writeError(w, 400, gen.VALIDATIONFAILED, "远程配对的来客屏仅可查看灯光")
		return
	}
	if body.Minutes < 5 || body.Minutes > 720 || len(body.Items) == 0 || len(body.Items) > 12 {
		writeError(w, 400, gen.VALIDATIONFAILED, "请选择 1 至 12 盏仿真灯，授权 5 分钟至 12 小时")
		return
	}
	hh := *a.HouseholdID
	until := time.Now().UTC().Add(min(s.session.TTL(), time.Duration(body.Minutes)*time.Minute))
	p := store.AccessPolicy{Restricted: true, ExpiresAt: &until}
	for _, id := range body.Items {
		p.Grants = append(p.Grants, store.Grant{ItemID: id, Control: body.Control, Capabilities: []string{"on"}})
	}
	tx, err := s.db().Begin(ctx)
	if err != nil {
		panelFailure(w)
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	var current bool
	err = tx.QueryRow(ctx, `SELECT true FROM app_user u JOIN login_session l ON l.user_id=u.id
       WHERE u.id=$1 AND u.household_id=$2 AND u.role='admin' AND l.id=$3 AND l.expires_at>now()
       AND u.access_revision::text=$4 FOR UPDATE OF u,l`, a.ID, hh, sid, a.AccessRevision).Scan(&current)
	if err != nil || !current {
		writeError(w, 403, gen.FORBIDDEN, "身份已变化，请重新登录")
		return
	}
	if !checkPanel(ctx, tx, hh, &p) {
		writeError(w, 400, gen.VALIDATIONFAILED, "请重新选择本家庭已分房、未绑定的标准仿真灯")
		return
	}
	if body.Pair {
		var random [10]byte
		if _, err := rand.Read(random[:]); err != nil {
			panelFailure(w)
			return
		}
		code := base32.StdEncoding.EncodeToString(random[:])
		digest := sha256.Sum256([]byte(code))
		deadline := time.Now().UTC().Add(3 * time.Minute)
		_, err = tx.Exec(ctx, `INSERT INTO guest_invite(token_hash,household_id,access_policy,expires_at,panel)
            VALUES($1,$2,$3,$4,true)`, digest[:], hh, p, deadline)
		if err != nil || auditAccess(ctx, tx, hh, a.ID, uuid.Nil, "pair-code") != nil || tx.Commit(ctx) != nil {
			panelFailure(w)
			return
		}
		writeJSON(w, 201, map[string]any{"code": code, "expiresAt": deadline, "panelUntil": until})
		return
	}
	if _, err = tx.Exec(ctx, "DELETE FROM login_session WHERE id=$1 AND user_id=$2", sid, a.ID); err != nil {
		panelFailure(w)
		return
	}
	s.finishPanel(ctx, w, tx, hh, p, a.ID)
}

func (s *Server) pairPanel(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var req struct {
		Code string `json:"code"`
	}
	if !decodeJSONBody(w, r, &req) {
		return
	}
	code := strings.ToUpper(strings.ReplaceAll(strings.TrimSpace(req.Code), " ", ""))
	fail := func() { writeError(w, 400, gen.VALIDATIONFAILED, "配对码无效、已使用或已过期") }
	if len(code) != 16 || s.db() == nil {
		fail()
		return
	}
	if c, e := r.Cookie(SessionCookieName); e == nil {
		if id, e := s.session.Verify(c.Value); e == nil {
			var active bool
			if err := s.db().QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM login_session WHERE user_id=$1 AND id=$2 AND expires_at>now())`, id, strings.Split(c.Value, ".")[2]).Scan(&active); err != nil {
				panelFailure(w)
				return
			}
			if active {
				writeError(w, 409, gen.CONFLICT, "请先退出本机账号，再配对共享屏")
				return
			}
		}
	}
	digest := sha256.Sum256([]byte(code))
	tx, err := s.db().Begin(ctx)
	if err != nil {
		panelFailure(w)
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	var hh uuid.UUID
	var p store.AccessPolicy
	err = tx.QueryRow(ctx, `DELETE FROM guest_invite WHERE token_hash=$1 AND panel AND expires_at>clock_timestamp()
        RETURNING household_id,access_policy`, digest[:]).Scan(&hh, &p)
	if err != nil || (!s.options.Demo && hh == store.DefaultHouseholdID) || !checkPanel(ctx, tx, hh, &p) {
		fail()
		return
	}
	s.finishPanel(ctx, w, tx, hh, p, uuid.Nil)
}

// The new principal and its only login are committed with the consumption
// of the pairing code or revocation of the old adult session.
func (s *Server) finishPanel(ctx context.Context, w http.ResponseWriter, tx pgx.Tx, hh uuid.UUID, p store.AccessPolicy, actor uuid.UUID) {
	id := uuid.New()
	label := "只读屏"
	if p.Grants[0].Control {
		label = "灯光屏"
	}
	name := label + " " + strings.ToUpper(id.String()[:6])
	user := "panel:" + id.String()
	cookie := s.session.Sign(id)
	sid := strings.Split(cookie, ".")[2]
	_, err := tx.Exec(ctx, `INSERT INTO app_user(id,household_id,username,display_name,role,password_hash,access_policy,panel)
        VALUES($1,$2,$3,$4,'member','!',$5,true)`, id, hh, user, name, p)
	if err != nil {
		panelFailure(w)
		return
	}
	_, err = tx.Exec(ctx, `INSERT INTO login_session(id,user_id,expires_at) VALUES($1,$2,$3)`, sid, id, *p.ExpiresAt)
	if actor == uuid.Nil {
		actor = id
	}
	if err != nil || auditAccess(ctx, tx, hh, actor, id, "panel") != nil || tx.Commit(ctx) != nil {
		panelFailure(w)
		return
	}
	http.SetCookie(w, &http.Cookie{Name: SessionCookieName, Value: cookie, Path: "/", HttpOnly: true, Secure: s.secure, SameSite: http.SameSiteLaxMode, MaxAge: max(1, int(time.Until(*p.ExpiresAt).Seconds()))})
	writeJSON(w, 201, map[string]any{"name": name, "expiresAt": p.ExpiresAt})
}

type panelLight struct {
	Slot     int    `json:"slot"`
	On       *bool  `json:"on"`
	Control  bool   `json:"control"`
	Revision string `json:"revision"`
	item     uuid.UUID
	updated  *time.Time
}

func (s *Server) panelLamps(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	a, ok := AccountFrom(ctx)
	if !ok || !a.Panel || a.HouseholdID == nil || !a.Policy.Restricted || a.Policy.Expired(time.Now()) || s.db() == nil {
		writeError(w, 403, gen.FORBIDDEN, "需要有效的共享屏授权")
		return
	}
	ids := make([]uuid.UUID, len(a.Policy.Grants))
	for i, g := range a.Policy.Grants {
		ids[i] = g.ItemID
	}
	rows, err := s.db().Query(ctx, `SELECT g.ord,i.id,i.room_hash,v.value::text::boolean,v.updated_at
        FROM unnest($1::uuid[]) WITH ORDINALITY AS g(id,ord)
        JOIN item i ON i.id=g.id JOIN item_type t ON t.key=i.type_key
        JOIN room_name rn ON rn.polygon_hash=i.room_hash AND rn.household_id=i.household_id
        LEFT JOIN capability_state v ON v.item_id=i.id AND v.capability_key='on' AND jsonb_typeof(v.value)='boolean'
        WHERE i.household_id=$2 AND `+panelLamp+` ORDER BY g.ord`, ids, *a.HouseholdID)
	if err != nil {
		panelFailure(w)
		return
	}
	list := make([]panelLight, 0, len(ids))
	for rows.Next() {
		var v panelLight
		var room string
		if err := rows.Scan(&v.Slot, &v.item, &room, &v.On, &v.updated); err != nil {
			rows.Close()
			panelFailure(w)
			return
		}
		if a.Policy.Grants[v.Slot-1].RoomHash != room || !store.CanViewItem(ctx, v.item) {
			continue
		}
		if v.updated != nil && v.On != nil {
			v.Control = store.CanControlItem(ctx, v.item, "on", !*v.On)
			value := fmt.Sprintf("%s/%s/%s/%d/%t", a.ID, a.AccessRevision, v.item, v.updated.UnixMicro(), *v.On)
			v.Revision = fmt.Sprintf("%x", sha256.Sum256([]byte(value)))
		}
		list = append(list, v)
	}
	if rows.Err() != nil {
		panelFailure(w)
		return
	}
	if r.Method == http.MethodGet {
		writeJSON(w, 200, map[string]any{"lamps": list})
		return
	}
	var req struct {
		Slot      int       `json:"slot"`
		Revision  string    `json:"revision"`
		On        *bool     `json:"on"`
		RequestID uuid.UUID `json:"requestId"`
	}
	if !decodeJSONBody(w, r, &req) {
		return
	}
	for _, v := range list {
		if v.Slot != req.Slot {
			continue
		}
		if !v.Control {
			writeError(w, 403, gen.FORBIDDEN, "此屏只可查看灯光")
			return
		}
		if req.On == nil || v.On == nil || req.RequestID == uuid.Nil || *v.On == *req.On || req.Revision != v.Revision {
			break
		}
		_, err := s.commands.Handle(ctx, control.Command{RequestID: req.RequestID, ItemID: v.item, CreatedBy: a.ID,
			CapabilityKey: "on", Value: *req.On, ExpectedUpdatedAt: v.updated, SimulatorOnly: true, Source: "automation"})
		if err != nil {
			var e *control.CommandError
			if errors.As(err, &e) && (e.Code == "CONFLICT" || e.Code == "FORBIDDEN") {
				break
			}
			writeError(w, 503, gen.INTERNAL, "结果未核实，请重新读取灯光状态")
			return
		}
		writeJSON(w, 202, map[string]bool{"accepted": true})
		return
	}
	writeError(w, 409, gen.CONFLICT, "灯光状态或使用保护有变化，请刷新核对")
}
