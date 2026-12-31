package api

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
)

type quietSettings struct {
	Start    string `json:"start"`
	End      string `json:"end"`
	Volume   int    `json:"volume"`
	TimeZone string `json:"timeZone"`
	BackupID string `json:"backupId"`
}

func (q quietSettings) valid() bool {
	if _, e := time.LoadLocation(q.TimeZone); e != nil || q.TimeZone == "" || q.TimeZone == "Local" {
		return false
	}
	if q.Volume < 0 || q.Volume > 100 {
		return false
	}
	if q.BackupID != "" {
		if _, err := uuid.Parse(q.BackupID); err != nil {
			return false
		}
	}
	if q.Start == "" && q.End == "" {
		return true
	}
	for _, t := range []string{q.Start, q.End} {
		if _, err := time.Parse("15:04", t); err != nil || len(t) != 5 {
			return false
		}
	}
	return q.Start != q.End
}

func (s *Server) quiet(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	a, ok := AccountFrom(ctx)
	if !ok || a.HouseholdID == nil || s.db() == nil || a.Policy.ExpiresAt != nil {
		writeError(w, 403, gen.FORBIDDEN, "需要正式家庭成员身份")
		return
	}
	var q quietSettings
	if r.Method == http.MethodGet {
		if err := s.db().QueryRow(ctx, `SELECT quiet_start,quiet_end,quiet_volume,time_zone,COALESCE(backup_id::text,'') FROM household WHERE id=$1`, *a.HouseholdID).Scan(&q.Start, &q.End, &q.Volume, &q.TimeZone, &q.BackupID); err != nil {
			writeError(w, 503, gen.INTERNAL, "暂时无法读取安静时段")
			return
		}
		if a.Role != "admin" {
			q.BackupID = ""
		}
		writeJSON(w, 200, q)
		return
	}
	if !requireAdmin(w, r) || !decodeJSONBody(w, r, &q) {
		return
	}
	if !q.valid() {
		writeError(w, 400, gen.VALIDATIONFAILED, "请检查时区、起止时间和音量上限")
		return
	}
	tx, e := s.db().Begin(ctx)
	if e != nil {
		writeError(w, 503, gen.INTERNAL, "暂时无法修改安静时段")
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	var previous string
	e = tx.QueryRow(ctx, `SELECT time_zone FROM household WHERE id=$1 AND EXISTS(SELECT 1 FROM app_user WHERE id=$2 AND household_id=$1 AND role='admin' AND access_revision::text=$3) FOR UPDATE`, *a.HouseholdID, a.ID, a.AccessRevision).Scan(&previous)
	if e == nil && q.BackupID != "" {
		var id uuid.UUID
		e = tx.QueryRow(ctx, `SELECT id FROM app_user WHERE id=$1 AND household_id=$2 AND role='member' AND access_policy->>'restricted'='false' AND access_policy->>'expiresAt' IS NULL FOR SHARE`, q.BackupID, *a.HouseholdID).Scan(&id)
	}
	if errors.Is(e, pgx.ErrNoRows) {
		writeError(w, 403, gen.FORBIDDEN, "需要有完整家庭权限的备用成员")
		return
	}
	if e == nil {
		_, e = tx.Exec(ctx, `UPDATE household SET quiet_start=$2,quiet_end=$3,quiet_volume=$4,time_zone=$5,backup_id=NULLIF($6,'')::uuid WHERE id=$1`, *a.HouseholdID, q.Start, q.End, q.Volume, q.TimeZone, q.BackupID)
	}
	if e == nil && previous != q.TimeZone {
		_, e = tx.Exec(ctx, "UPDATE app_user SET access_revision=access_revision+1 WHERE household_id=$1", *a.HouseholdID)
	}
	if e == nil {
		e = auditAccess(ctx, tx, *a.HouseholdID, uuid.UUID(a.ID), uuid.Nil, "quiet")
	}
	if e != nil || tx.Commit(ctx) != nil {
		writeError(w, 409, gen.CONFLICT, "配置未保存，请重新读取后再试")
		return
	}
	w.WriteHeader(204)
}

type contact struct {
	ID        string `json:"id"`
	Name      string `json:"displayName"`
	CanBackup bool   `json:"canBackup"`
}
type householdMessage struct {
	ID        string    `json:"id"`
	Kind      string    `json:"kind"`
	Message   string    `json:"message"`
	CreatedAt time.Time `json:"createdAt"`
	Status    string    `json:"status"`
	Outgoing  bool      `json:"outgoing"`
	From      string    `json:"from"`
	To        string    `json:"to"`
	FromID    string    `json:"fromId"`
	ToID      string    `json:"toId"`
}

// A warning goes to the current administrator. A specifically nominated
// unrestricted backup can take over only after ten unacknowledged minutes.
const warningViewer = `(e.kind='warning' AND me.access_policy->>'restricted'='false' AND (
 me.role='admin' OR
 (h.backup_id=me.id AND ((e.status IN ('sent','delivered') AND e.created_at<=now()-interval '10 minutes') OR e.accepted_by=me.id))
 ))`

func (s *Server) readInbox(r *http.Request, a Account) (any, error) {
	ctx := r.Context()
	hh := *a.HouseholdID
	var paused bool
	if err := s.db().QueryRow(ctx, "SELECT checkin_paused FROM app_user WHERE id=$1 AND household_id=$2", a.ID, hh).Scan(&paused); err != nil {
		return nil, err
	}
	people, err := s.db().Query(ctx, `SELECT id::text,display_name,(role='member' AND access_policy->>'restricted'='false')
 FROM app_user WHERE household_id=$1 AND id<>$2 AND access_policy->>'expiresAt' IS NULL ORDER BY display_name,id`, hh, a.ID)
	if err != nil {
		return nil, err
	}
	contacts, err := pgx.CollectRows(people, pgx.RowToStructByPos[contact])
	if err != nil {
		return nil, err
	}
	rows, err := s.db().Query(ctx, `SELECT e.id::text,e.kind,CASE WHEN e.status='withdrawn' THEN '已撤回' ELSE e.message END,e.created_at,e.status,COALESCE(e.sender=me.id,false),
 COALESCE(f.display_name,'设备监测'),CASE WHEN e.kind='warning' THEN '家庭管理员' ELSE t.display_name END,COALESCE(e.sender::text,''),e.recipient::text
 FROM household_event e JOIN household h ON h.id=e.household_id JOIN app_user me ON me.household_id=h.id AND me.id=$2
 LEFT JOIN app_user f ON f.id=e.sender JOIN app_user t ON t.id=e.recipient
 WHERE e.household_id=$1 AND ((e.kind<>'warning' AND (e.sender=me.id OR e.recipient=me.id)) OR `+warningViewer+`)
 ORDER BY (e.kind='warning' AND e.status<>'resolved') DESC,e.created_at DESC LIMIT 100`, hh, a.ID)
	if err != nil {
		return nil, err
	}
	events, err := pgx.CollectRows(rows, pgx.RowToStructByPos[householdMessage])
	if err != nil {
		return nil, err
	}
	return map[string]any{"people": contacts, "events": events, "paused": paused}, nil
}

func (s *Server) inbox(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	a, ok := AccountFrom(ctx)
	if !ok || a.HouseholdID == nil || s.db() == nil || a.Policy.ExpiresAt != nil {
		writeError(w, 403, gen.FORBIDDEN, "站内收件箱仅面向正式家庭成员")
		return
	}
	hh := *a.HouseholdID
	if r.Method == http.MethodGet {
		out, e := s.readInbox(r, a)
		if e != nil {
			s.log.WarnContext(ctx, "读取收件箱失败", "err", e)
			writeError(w, 503, gen.INTERNAL, "收件箱暂时不可用")
			return
		}
		writeJSON(w, 200, out)
		return
	}
	var b struct {
		Kind   string `json:"kind"`
		To     string `json:"to"`
		Status string `json:"status"`
		Paused *bool  `json:"paused"`
	}
	if !decodeJSONBody(w, r, &b) {
		return
	}
	if r.Method == http.MethodPost {
		target, e := uuid.Parse(b.To)
		text := map[string]string{"safe": "我平安", "arrived": "我到家了"}[b.Kind]
		if e != nil || text == "" || target == uuid.UUID(a.ID) {
			writeError(w, 400, gen.VALIDATIONFAILED, "请选择收件人和报平安类型")
			return
		}
		if !s.authLimit.allow("checkin/"+a.ID.String(), 10, time.Now()) {
			writeError(w, 429, gen.FORBIDDEN, "请稍后再发送")
			return
		}
		tag, e := s.db().Exec(ctx, `INSERT INTO household_event(household_id,sender,recipient,kind,message)
     SELECT $1,$2,$3,$4,$5 FROM app_user me JOIN app_user recipient ON recipient.household_id=me.household_id
     WHERE me.id=$2 AND me.household_id=$1 AND me.checkin_paused=false AND recipient.id=$3
       AND me.access_revision::text=$6 AND recipient.access_policy->>'expiresAt' IS NULL`, hh, a.ID, target, b.Kind, text, a.AccessRevision)
		if e != nil {
			writeError(w, 503, gen.INTERNAL, "未送达，请核对连接后重试")
			return
		}
		if tag.RowsAffected() != 1 {
			writeError(w, 403, gen.FORBIDDEN, "发送已暂停或该成员不可用")
			return
		}
	} else if id := chi.URLParam(r, "id"); id == "" {
		if b.Paused == nil {
			writeError(w, 400, gen.VALIDATIONFAILED, "未指定暂停设置")
			return
		}
		tag, err := s.db().Exec(ctx, "UPDATE app_user SET checkin_paused=$1 WHERE id=$2 AND household_id=$3", *b.Paused, a.ID, hh)
		if err != nil || tag.RowsAffected() != 1 {
			writeError(w, 409, gen.CONFLICT, "保存暂停设置失败")
			return
		}
	} else {
		eventID, e := uuid.Parse(id)
		if e != nil || strings.TrimSpace(b.Status) == "" {
			writeError(w, 400, gen.VALIDATIONFAILED, "无效的事件或状态")
			return
		}
		tag, e := s.db().Exec(ctx, `UPDATE household_event e SET status=$4,
     delivered_at=CASE WHEN $4 IN ('delivered','accepted') THEN COALESCE(delivered_at,now()) ELSE delivered_at END,
     accepted_at=CASE WHEN $4='accepted' THEN now() ELSE accepted_at END,
     accepted_by=CASE WHEN $4='accepted' THEN me.id ELSE accepted_by END,
     resolved_at=CASE WHEN $4 IN ('resolved','withdrawn') THEN now() ELSE resolved_at END
   FROM household h JOIN app_user me ON me.household_id=h.id AND me.id=$2
   WHERE e.id=$3 AND e.household_id=$1 AND h.id=e.household_id AND (
     ($4='withdrawn' AND e.sender=me.id AND e.kind<>'warning' AND e.status IN ('sent','delivered','accepted')) OR
     (((e.kind<>'warning' AND e.recipient=me.id) OR `+warningViewer+`) AND (
       ($4='delivered' AND e.status IN ('sent','delivered')) OR
       ($4='accepted' AND e.status IN ('sent','delivered')) OR
       ($4='resolved' AND e.status='accepted' AND (e.accepted_by=me.id OR e.kind='warning' AND me.role='admin'))
     )))`, hh, a.ID, eventID, b.Status)
		if e != nil || tag.RowsAffected() != 1 {
			writeError(w, 409, gen.CONFLICT, "事件已变更或不属于你，请刷新收件箱")
			return
		}
	}
	w.WriteHeader(204)
}
