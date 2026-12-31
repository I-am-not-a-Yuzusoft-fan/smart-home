package api

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/google/uuid"
	openapi_types "github.com/oapi-codegen/runtime/types"
	"golang.org/x/crypto/bcrypt"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device/mijialan"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/policy"
	itemstore "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

// SessionCookieName 是会话 Cookie 的名字，与契约里的 securityScheme 一致。
const SessionCookieName = "session"

// Username 是登录时提交的用户名。
type Username = string

// Account 是鉴权需要的最小用户投影，避免接口层依赖生成代码的行结构。
type Account struct {
	Panel          bool
	ID             openapi_types.UUID
	Username       string
	DisplayName    string
	PasswordHash   string
	Role           string
	HouseholdID    *uuid.UUID
	HouseholdName  string
	InviteToken    string
	AccessRevision string
	TimeZone       string
	Policy         itemstore.AccessPolicy
}

// AccountStore 读取账号。接口层只依赖这一个方法，方便换成任意实现。
type AccountStore interface {
	AccountByUsername(ctx context.Context, username Username) (Account, error)
	AccountByID(ctx context.Context, id openapi_types.UUID) (Account, error)
}

// ErrAccountNotFound 表示账号不存在。
var ErrAccountNotFound = errors.New("账号不存在")

// Server 实现契约里的全部 handler。
type Server struct {
	edits                      sync.Map // household ID -> *editSessions
	dotRunMu                   sync.Mutex
	wakeMinute, wakeActivation int64 // Protected by dotRunMu.
	gen.Unimplemented

	accounts           AccountStore
	plan               PlanStore
	itemTypes          ItemTypeStore
	items              ItemStore
	commands           CommandHandler
	modes              *control.ModeRunner
	simEnv             *control.SimEnvStore
	butler             ButlerStore
	models             modelSettings
	modelTasks         requestSlots
	llm                *policy.LLMClient
	butlerSessions     *butlerSessionStore
	butlerWhitelist    *butlerWhitelistCache
	runtimeSecrets     RuntimeSecretStore
	touchMu            sync.Mutex
	lastTouch          map[uuid.UUID]time.Time
	mijiaQR            *mijialan.QRSessionManager
	mijiaTokens        mijialan.WritableTokenStore
	mijiaCloudSessions mijialan.CloudSessionStore
	staticDir          string
	ws                 *Hub
	sensors            *control.SensorReporter
	session            *SessionCodec
	secure             bool
	log                *slog.Logger
	version            string
	options            DeploymentOptions
	authLimit          attemptLimiter
	budgetSlots        requestSlots
}

// New 构造接口层。secure 为 true 时 Cookie 带 Secure（生产用）。
func New(accounts AccountStore, plan PlanStore, itemTypes ItemTypeStore, items ItemStore, commands CommandHandler, session *SessionCodec, secure bool, version string, log *slog.Logger) *Server {
	return &Server{
		accounts:        accounts,
		options:         DeploymentOptions{Demo: true, Channel: "stable"},
		plan:            plan,
		itemTypes:       itemTypes,
		items:           items,
		commands:        commands,
		models:          modelSettings{dir: ".cache/butler-models"},
		butlerSessions:  newButlerSessionStore(),
		butlerWhitelist: newButlerWhitelistCache(),
		lastTouch:       make(map[uuid.UUID]time.Time),
		session:         session,
		secure:          secure,
		version:         version,
		log:             log,
	}
}

func (s *Server) SetHub(hub *Hub) {
	s.ws = hub
	if hub != nil {
		hub.validate = s.current
	}
}

func (s *Server) SetSensorReporter(reporter *control.SensorReporter) {
	s.sensors = reporter
}

func (s *Server) SetModeRunner(runner *control.ModeRunner) {
	s.modes = runner
}

func (s *Server) SetSimEnv(env *control.SimEnvStore) {
	s.simEnv = env
}

func (s *Server) SetButler(store ButlerStore, llm *policy.LLMClient) {
	s.butler = store
	s.llm = llm
}

// SetRuntimeSecrets 注入加密持久化运行期配置存储（支持跨冷启动保留、7 天未登录过期与重部署自动失效）。
func (s *Server) SetRuntimeSecrets(store RuntimeSecretStore) {
	s.runtimeSecrets = store
}

// touchUserActivity 在用户登录或活跃访问时续期 7 天有效期（非强制模式下每用户每 5 分钟至多写一次库）。
func (s *Server) touchUserActivity(_ context.Context, userID uuid.UUID, force bool) {
	if s == nil || s.runtimeSecrets == nil {
		return
	}
	now := time.Now()
	s.touchMu.Lock()
	if !force {
		if prev, ok := s.lastTouch[userID]; ok && now.Sub(prev) < 5*time.Minute {
			s.touchMu.Unlock()
			return
		}
	}
	s.lastTouch[userID] = now
	s.touchMu.Unlock()
	go func() {
		touchCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = s.runtimeSecrets.TouchUserActivity(touchCtx, userID)
	}()
}

// StartButlerSessionCleanup removes expired conversation data even while idle.
func (s *Server) StartButlerSessionCleanup(ctx context.Context) {
	go func() {
		ticker := time.NewTicker(time.Minute)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				s.butlerSessions.cleanupExpired()
			}
		}
	}()
}

func (s *Server) SetMijiaQR(mgr *mijialan.QRSessionManager, tokens mijialan.WritableTokenStore) {
	s.mijiaQR = mgr
	s.mijiaTokens = tokens
}

// SetMijiaCloudSessions 注入米家云控会话存储，用于云端部署时在扫码绑定后保留云 RPC 会话。
func (s *Server) SetMijiaCloudSessions(store mijialan.CloudSessionStore) {
	s.mijiaCloudSessions = store
}

// SetStaticDir 启用前端静态产物托管（设置 STATIC_DIR 时生效；本地开发为空不影响 Vite 代理）。
func (s *Server) SetStaticDir(dir string) {
	s.staticDir = dir
}

// dummyHash 是固定口令 "dummy-password" 的 bcrypt 结果，只用来抹平时间差。
var dummyHash = []byte("$2a$12$7rJGAyaJnlHTZ9qVnGoJ9ekDVRyCFU0PeLS4uHMNhhny5gT9R8ukK")

// Healthz 不鉴权、不读库，只证明进程在跑。
func (s *Server) Healthz(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "version": s.version})
}

// Login 校验口令并设置会话 Cookie。用户不存在与口令错误返回同一个 401，避免枚举账号。
func (s *Server) Login(w http.ResponseWriter, r *http.Request) {
	var req gen.LoginRequest
	r.Body = http.MaxBytesReader(w, r.Body, 4<<10)
	if !decodeJSONBody(w, r, &req) {
		return
	}
	if req.Username == "" || req.Password == "" {
		writeError(w, http.StatusBadRequest, gen.VALIDATIONFAILED, "用户名与口令不能为空")
		return
	}
	acct, err := s.accounts.AccountByUsername(r.Context(), req.Username)
	if err != nil {
		if errors.Is(err, ErrAccountNotFound) {
			// 账号不存在时也做一次等价开销的哈希比对：否则响应时间
			// 会明显短于「账号存在但口令错」，等于把账号是否存在说出去。
			_ = bcrypt.CompareHashAndPassword(dummyHash, []byte(req.Password))
			writeError(w, http.StatusUnauthorized, gen.UNAUTHENTICATED, "用户名或口令错误")
			return
		}
		s.log.ErrorContext(r.Context(), "查询账号失败", "err", err)
		writeError(w, http.StatusInternalServerError, gen.INTERNAL, "服务内部错误")
		return
	}
	if acct.Panel || bcrypt.CompareHashAndPassword([]byte(acct.PasswordHash), []byte(req.Password)) != nil {
		writeError(w, http.StatusUnauthorized, gen.UNAUTHENTICATED, "用户名或口令错误")
		return
	}
	if !s.issueSession(w, r, acct) {
		return
	}
	writeJSON(w, http.StatusOK, s.sessionUserPayload(acct))
}

// Logout 让浏览器丢弃会话 Cookie；重复调用无副作用。
func (s *Server) Logout(w http.ResponseWriter, r *http.Request) {
	if !s.revokeSession(w, r, false) {
		return
	}
	s.clearSession(w)
}

func (s *Server) clearSession(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name:     SessionCookieName,
		Value:    "",
		Path:     "/",
		HttpOnly: true,
		Secure:   s.secure,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   -1,
	})
	w.WriteHeader(http.StatusNoContent)
}

// Me 返回当前会话的用户，供前端启动时判断登录状态。
func (s *Server) Me(w http.ResponseWriter, r *http.Request) {
	acct, ok := AccountFrom(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, gen.UNAUTHENTICATED, "未登录")
		return
	}
	writeJSON(w, http.StatusOK, s.sessionUserPayload(acct))
}

func sessionUser(a Account) gen.SessionUser {
	return gen.SessionUser{
		Id:          a.ID,
		Username:    a.Username,
		DisplayName: a.DisplayName,
		Role:        gen.SessionUserRole(a.Role),
	}
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func writeError(w http.ResponseWriter, status int, code gen.ErrorErrorCode, message string) {
	writeJSON(w, status, gen.Error{Error: struct {
		Code    gen.ErrorErrorCode `json:"code"`
		Message string             `json:"message"`
	}{Code: code, Message: message}})
}
