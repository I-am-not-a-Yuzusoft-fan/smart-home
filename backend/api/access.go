package api

import (
	"context"
	"crypto/subtle"
	"errors"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
	store "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

// DeploymentOptions contains no cloud credentials. The installation code grants
// permission to create a household in this installation, never deployment rights.
type DeploymentOptions struct {
	Demo              bool
	Channel           string
	RegistrationCode  string
	Group             string
	AllowCloudDevices bool
	BuildID           string
}

func (s *Server) ConfigureDeployment(o DeploymentOptions) {
	s.options = o
	if pg, ok := s.accounts.(*PGAccounts); ok {
		pg.blockDemo = !o.Demo
	}
}

func (s *Server) PublicConfig(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"demo": s.options.Demo, "version": s.version, "channel": s.options.Channel, "buildId": s.buildID(),
		"agentEnabled": agentEnabled(), "registrationCodeRequired": s.options.RegistrationCode != "",
	})
}

func (s *Server) db() *pgxpool.Pool {
	if pg, ok := s.accounts.(*PGAccounts); ok {
		return pg.pool
	}
	return nil
}

func (s *Server) allowRegistration(w http.ResponseWriter, role, code, password, name string) bool {
	if len([]rune(name)) > 64 || (!s.options.Demo && len(password) < 10) {
		writeError(w, 400, gen.VALIDATIONFAILED, "家庭名称最多 64 个字符，正式环境口令至少 10 个字节")
		return false
	}
	if role == "admin" && s.options.RegistrationCode != "" && subtle.ConstantTimeCompare([]byte(code), []byte(s.options.RegistrationCode)) != 1 {
		writeError(w, 403, gen.FORBIDDEN, "创建家庭需要本组的注册码")
		return false
	}
	return true
}

type sessionKey struct{}
type confirmedDeviceKey struct{}

// Only the signed session ID is persisted. No password, cookie or device secret.
func (s *Server) issueSession(w http.ResponseWriter, r *http.Request, a Account) bool {
	if !s.options.Demo && a.HouseholdID != nil && *a.HouseholdID == store.DefaultHouseholdID {
		writeError(w, 403, gen.FORBIDDEN, "正式环境不开放演示账号")
		return false
	}
	if a.Policy.Expired(time.Now()) {
		writeError(w, 403, gen.FORBIDDEN, "家庭访问已到期，请联系管理员")
		return false
	}
	token := s.session.Sign(a.ID)
	if db := s.db(); db != nil {
		sid := strings.Split(token, ".")[2]
		_, err := db.Exec(r.Context(), "INSERT INTO login_session (id,user_id,expires_at) VALUES ($1,$2,$3)", sid, uuid.UUID(a.ID), time.Now().Add(s.session.TTL()))
		if err != nil {
			writeError(w, 503, gen.INTERNAL, "无法建立会话，请稍后重试")
			return false
		}
	}
	s.touchUserActivity(r.Context(), uuid.UUID(a.ID), true)
	http.SetCookie(w, &http.Cookie{Name: SessionCookieName, Value: token, Path: "/", HttpOnly: true,
		Secure: s.secure, SameSite: http.SameSiteLaxMode, MaxAge: int(s.session.TTL() / time.Second)})
	return true
}

func (s *Server) revokeSession(w http.ResponseWriter, r *http.Request, all bool) bool {
	c, err := r.Cookie(SessionCookieName)
	if err != nil {
		return true
	}
	uid, err := s.session.Verify(c.Value)
	if err != nil {
		return true
	}
	if db := s.db(); db != nil {
		sid := strings.Split(c.Value, ".")[2]
		_, err = db.Exec(r.Context(), "DELETE FROM login_session WHERE user_id=$1 AND (id=$2 OR $3)", uuid.UUID(uid), sid, all)
		if err != nil {
			writeError(w, 503, gen.INTERNAL, "退出尚未确认，请重试")
			return false
		}
	}
	return true
}

func (s *Server) logoutAll(w http.ResponseWriter, r *http.Request) {
	if s.revokeSession(w, r, true) {
		s.clearSession(w)
	}
}

func (s *Server) current(ctx context.Context, a Account, session string) (bool, error) {
	if !s.Active(ctx) || a.Policy.Expired(time.Now()) {
		return false, nil
	}
	if !s.options.Demo && a.HouseholdID != nil && *a.HouseholdID == store.DefaultHouseholdID {
		return false, nil
	}
	db := s.db()
	if db == nil {
		return true, nil
	}
	var ok bool
	err := db.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM login_session ls JOIN app_user u ON u.id=ls.user_id
       WHERE ls.id=$1 AND ls.user_id=$2 AND ls.expires_at>now() AND u.access_revision::text=$3
       AND u.household_id IS NOT DISTINCT FROM $4::uuid AND u.role=$5)`,
		session, uuid.UUID(a.ID), a.AccessRevision, a.HouseholdID, a.Role).Scan(&ok)
	return ok, err
}

// An immutable per-request policy is derived exclusively from the server account.
func (s *Server) accessContext(ctx context.Context, a Account, session string) (context.Context, error) {
	ctx = context.WithValue(ctx, accountKey{}, a)
	ctx = context.WithValue(ctx, sessionKey{}, session)
	if a.HouseholdID != nil {
		ctx = store.WithHousehold(ctx, *a.HouseholdID)
	}
	if a.TimeZone == "" {
		a.TimeZone = "Asia/Shanghai"
	}
	loc, err := time.LoadLocation(a.TimeZone)
	if err != nil {
		return ctx, err
	}
	return store.WithAccess(ctx, a.Policy, loc), nil
}

// Authorize is called at the device boundary, including delayed mode steps.
// A caller cannot adopt an administrator's rights by forwarding a device ID.
func (s *Server) Authorize(ctx context.Context, actor, item uuid.UUID, capability string, value any) error {
	if dispatch, ok := ctx.Value(dotDispatchKey{}).(*dotDispatch); ok {
		return s.authorizeRoutine(ctx, dispatch, actor, item, capability, value)
	}
	a, ok := AccountFrom(ctx)
	denied := errors.New("此设备或时段未获授权，请重新检查家庭权限")
	if !ok || a.HouseholdID == nil || actor != uuid.UUID(a.ID) || *a.HouseholdID != store.HouseholdFrom(ctx) {
		return denied
	}
	sid, _ := ctx.Value(sessionKey{}).(string)
	if valid, err := s.current(ctx, a, sid); err != nil || !valid {
		return denied
	}
	if !store.CanViewItem(ctx, item) {
		return denied
	}
	if value != nil && !store.CanControlItem(ctx, item, capability, value) {
		return denied
	}
	if db := s.db(); db != nil {
		var room, key string
		if err := db.QueryRow(ctx, "SELECT COALESCE(room_hash,''),type_key FROM item WHERE id=$1 AND household_id=$2", item, *a.HouseholdID).Scan(&room, &key); err != nil {
			return denied
		}
		if a.Policy.Restricted {
			sameRoom := false
			for _, g := range a.Policy.Grants {
				if g.ItemID == item && g.RoomHash != "" && g.RoomHash == room {
					sameRoom = true
					break
				}
			}
			if !sameRoom {
				return denied
			}
		}
		if value != nil {
			if a.Role != "admin" && room == "" {
				return denied
			}
			if key == "smart_lock" || key == "smart_plug" || capability == "locked" {
				confirmed, _ := ctx.Value(confirmedDeviceKey{}).(string)
				if a.Role != "admin" || confirmed != item.String() {
					return errors.New("门锁或插座需要管理员在设备面板二次确认")
				}
			}
		}
	}
	return nil
}

// Request paths are checked before dispatch, not only in the React interface.
func (s *Server) permitPath(r *http.Request, a Account) bool {
	p := r.URL.Path
	// A shared browser may have logged into a different account in another tab.
	if expected := r.Header.Get("X-Model-User"); strings.HasPrefix(p, "/api/butler/") && expected != "" && expected != a.ID.String() {
		return false
	}
	get := r.Method == http.MethodGet || r.Method == http.MethodHead
	if a.Panel {
		return (get && p == "/api/auth/me") || (p == "/api/panel" && (get || r.Method == http.MethodPost))
	}
	if !s.options.Demo {
		if strings.Contains(p, "/homekit/") || strings.HasSuffix(p, "/probe") && strings.HasPrefix(p, "/api/items/") {
			return false
		}
		if strings.Contains(p, "/mijia/") && !s.options.AllowCloudDevices {
			return false
		}
	}
	if a.Role != "admin" {
		for _, prefix := range []string{"/api/plan", "/api/walls", "/api/rooms", "/api/openings", "/api/item-types", "/api/mijia/"} {
			if strings.HasPrefix(p, prefix) && (!get || prefix == "/api/mijia/") {
				return false
			}
		}
		if !get && (p == "/api/items" || strings.HasPrefix(p, "/api/items/")) && !strings.HasSuffix(p, "/commands") && !strings.HasSuffix(p, "/safety") {
			return false
		}
		if !get && strings.HasPrefix(p, "/api/sim/") {
			return false
		}
		if p == "/api/items/export" {
			return false
		}
	}
	if p == "/api/sim/config" && (!s.options.Demo || a.HouseholdID != nil && *a.HouseholdID != store.DefaultHouseholdID) {
		return false
	}
	if !a.Policy.Restricted {
		return true
	}
	switch p {
	case "/api/auth/me", "/api/auth/logout-all", "/api/household/leave", "/ws/state",
		"/api/items", "/api/item-types", "/api/butler/parse", "/api/butler/execute":
		return true
	}
	if (p == "/api/household/quiet" && get) || p == "/api/household/inbox" || strings.HasPrefix(p, "/api/household/inbox/") {
		return a.Policy.ExpiresAt == nil
	}
	if strings.HasPrefix(p, "/api/agent/") {
		return true
	}
	parts := strings.Split(p, "/")
	if len(parts) != 5 || parts[2] != "items" {
		return false
	}
	id, err := uuid.Parse(parts[3])
	if err != nil || !store.CanViewItem(r.Context(), id) {
		return false
	}
	switch parts[4] {
	case "states", "history":
		return get
	case "commands":
		return r.Method == http.MethodPost
	case "safety":
		return get
	}
	return false
}

// Bound expensive authentication work in one micro-deployment. This is only
// the application guard; upstream controls should also cover multiple replicas.
type attemptLimiter struct {
	sync.Mutex
	counters map[string]attempt
}
type attempt struct {
	until time.Time
	count int
}

func (l *attemptLimiter) allow(key string, limit int, now time.Time) bool {
	l.Lock()
	defer l.Unlock()
	if l.counters == nil {
		l.counters = map[string]attempt{}
	}
	a, ok := l.counters[key]
	if !ok && len(l.counters) >= 2048 {
		for k, b := range l.counters {
			if !now.Before(b.until) {
				delete(l.counters, k)
			}
		}
		if len(l.counters) >= 2048 {
			return false
		}
	}
	if !now.Before(a.until) {
		a = attempt{until: now.Add(time.Minute)}
	}
	if a.count >= limit {
		return false
	}
	a.count++
	l.counters[key] = a
	return true
}

func (s *Server) protect(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "same-origin")
		w.Header().Set("X-Frame-Options", "DENY")
		if strings.HasPrefix(r.URL.Path, "/api/") {
			w.Header().Set("Cache-Control", "no-store")
		}
		if r.Body != nil && r.Method != "GET" {
			limit := int64(256 << 10)
			if r.Method == "POST" && (r.URL.Path == "/api/butler/parse" || r.URL.Path == "/api/agent/infer") {
				limit = maxChatBody
			} else if strings.HasPrefix(r.URL.Path, "/api/plan/underlay") || r.URL.Path == "/api/items/import" {
				limit = 12 << 20
			} else if strings.HasPrefix(r.URL.Path, "/api/plan") {
				limit = 2 << 20
			}
			r.Body = http.MaxBytesReader(w, r.Body, limit)
		}
		if r.Method == "POST" {
			limit := 0
			switch r.URL.Path {
			case "/api/auth/login":
				limit = 40
			case "/api/auth/register":
				limit = 12
			case "/api/butler/parse", "/api/butler/probe":
				limit = 60
			case "/api/auth/panel", "/api/household/bind":
				limit = 20
			case "/api/panel", "/api/household/panels":
				limit = 30
			}
			if limit != 0 {
				ip, _, err := net.SplitHostPort(r.RemoteAddr)
				if err != nil {
					ip = r.RemoteAddr
				}
				if !s.authLimit.allow(ip+"|"+r.URL.Path, limit, time.Now()) {
					w.Header().Set("Retry-After", "60")
					writeError(w, 429, gen.FORBIDDEN, "请稍后再试，操作过于频繁")
					return
				}
				// The chat decoder budgets a canvas and bounded history separately.
				if r.URL.Path != "/api/butler/parse" {
					r.Body = http.MaxBytesReader(w, r.Body, 4096)
				}
			}
		}
		next.ServeHTTP(w, r)
	})
}
