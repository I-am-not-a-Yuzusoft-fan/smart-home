package api

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
	itemstore "github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
	"github.com/google/uuid"
)

const editLimit = 20

type editHistory struct {
	agentDepth       int // consecutive edits made by this page’s Agent
	revision         int64
	initial, current *layoutSnapshot
	past, future     []*layoutSnapshot
	touched          time.Time
}

func pushEdit(stack []*layoutSnapshot, s *layoutSnapshot) []*layoutSnapshot {
	if len(stack) == editLimit {
		stack = stack[1:]
	}
	return append(stack, s)
}

func (h *editHistory) snapshots() []*layoutSnapshot {
	snapshots := []*layoutSnapshot{h.initial, h.current}
	snapshots = append(snapshots, h.past...)
	return append(snapshots, h.future...)
}

func (h *editHistory) rememberRemoved(before, after *layoutSnapshot) {
	for _, snapshot := range h.snapshots() {
		snapshot.RememberRemoved(before, after)
	}
}

// 某个自定义类型删除后，仅让引用该模板的页面失效，防止同名新类型复用旧设备。
func (sessions *editSessions) invalidateType(key, caller string, w http.ResponseWriter) {
	for id, h := range sessions.pages {
		for _, snap := range h.snapshots() {
			if snap.UsesType(key) {
				delete(sessions.pages, id)
				if id == caller {
					w.Header().Set("X-Plan-History", "stale")
				}
				break
			}
		}
	}
}

func (h *editHistory) describe(w http.ResponseWriter, key string) {
	w.Header().Set("X-Plan-Revision", planRevision(key, h.revision))
	w.Header().Set("X-Plan-History", fmt.Sprintf(`{"undo":%d,"redo":%d,"dirty":%t,"agentUndo":%t}`, len(h.past), len(h.future), !h.current.Same(h.initial), h.agentDepth > 0))
	w.Header().Set("Cache-Control", "no-store")
}

type editSessions struct {
	mu    sync.Mutex
	pages map[string]*editHistory
}

func (s *Server) editsFor(ctx context.Context) *editSessions {
	v, _ := s.edits.LoadOrStore(itemstore.HouseholdFrom(ctx), &editSessions{})
	return v.(*editSessions)
}

func pageKey(r *http.Request) string {
	acct, ok := AccountFrom(r.Context())
	id, err := uuid.Parse(r.Header.Get("X-Plan-Page"))
	if !ok || acct.Role != "admin" || err != nil {
		return ""
	}
	return acct.ID.String() + ":" + scopedConversation(r.Context(), acct, id.String())
}

func (sessions *editSessions) open(key string, initial *layoutSnapshot) *editHistory {
	if sessions.pages == nil {
		sessions.pages = make(map[string]*editHistory)
	}
	// 只保留近期使用的页面，刷新页面后旧的撤销栈不会无限积累。
	if len(sessions.pages) >= 12 {
		var oldest string
		for k, h := range sessions.pages {
			if oldest == "" || h.touched.Before(sessions.pages[oldest].touched) {
				oldest = k
			}
		}
		delete(sessions.pages, oldest)
	}
	h := &editHistory{initial: initial, current: initial, touched: time.Now(), revision: initial.Revision()}
	sessions.pages[key] = h
	return h
}

func layoutWrite(r *http.Request) bool {
	if r.Method == http.MethodGet || r.Method == http.MethodHead {
		return false
	}
	path := r.URL.Path
	if strings.HasPrefix(path, "/api/items/") && strings.HasSuffix(path, "/mijia/bind") {
		return true
	}
	if path == "/api/plan" || path == "/api/plan/underlay" || path == "/api/plan/selection" || path == "/api/agent/plan" || path == "/api/mijia/placements" {
		return true
	}
	for _, prefix := range []string{"/api/walls", "/api/openings", "/api/rooms", "/api/items"} {
		if path == prefix || (strings.HasPrefix(path, prefix+"/") && !strings.Contains(path[len(prefix)+1:], "/")) {
			return true
		}
	}
	return false
}

// A revision is meaningful only to the account, household, session and page
// that read it. The database counter, rather than an in-memory stack, decides
// whether an edit may commit.
func planRevision(key string, revision int64) string {
	return fmt.Sprintf("%x", sha256.Sum256([]byte(fmt.Sprintf("%s/%d", key, revision))))
}

func writeStaleLayout(w http.ResponseWriter) {
	w.Header().Del("X-Plan-Revision")
	w.Header().Set("X-Plan-History", "stale")
	writeError(w, http.StatusConflict, gen.CONFLICT, "户型或本页历史已变化，请重新读取后再编辑")
}

// Check the transaction outcome before exposing any response. In particular,
// an older handler may return a generic error when the revision check fails.
type editWriter struct {
	http.ResponseWriter
	check          *itemstore.LayoutCheck
	publish        func() bool
	wrote, blocked bool
}

func (w *editWriter) WriteHeader(status int) {
	if w.wrote {
		return
	}
	w.wrote = true
	if (w.check != nil && w.check.Conflict()) || (status >= 200 && status < 300 && w.publish != nil && !w.publish()) {
		w.blocked = true
		writeStaleLayout(w.ResponseWriter)
		return
	}
	w.ResponseWriter.WriteHeader(status)
}
func (w *editWriter) Write(data []byte) (int, error) {
	if !w.wrote {
		w.WriteHeader(http.StatusOK)
	}
	if w.blocked {
		return len(data), nil
	}
	return w.ResponseWriter.Write(data)
}

func (s *Server) trackEdits(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		read := r.Method == http.MethodGet && r.URL.Path == "/api/plan"
		supplied := r.Header.Get("X-Plan-Revision")
		items := r.Method == http.MethodGet && r.URL.Path == "/api/items" && supplied != ""
		repo, ok := s.plan.(layoutStore)
		if !ok || !(read || items || layoutWrite(r)) {
			next.ServeHTTP(w, r)
			return
		}
		key := pageKey(r)
		if key == "" && (supplied != "" || r.Header.Get("X-Plan-Page") != "") {
			writeStaleLayout(w)
			return
		}
		editor := r.Header.Get("X-Agent-Editor") == "1"
		if editor {
			actor, signed := AccountFrom(r.Context())
			if !signed || !agentEnabled() || key == "" || supplied == "" || read || items || actor.Role != "admin" || actor.Panel || actor.Policy.Restricted ||
				actor.HouseholdID == nil || actor.ID.String() != r.Header.Get("X-Agent-User") || actor.HouseholdID.String() != r.Header.Get("X-Agent-Home") ||
				actor.AccessRevision == "" || actor.AccessRevision != r.Header.Get("X-Agent-Access") {
				writeError(w, 403, gen.FORBIDDEN, "画布授权已改变，请重新打开助手。")
				return
			}
			deleting := r.Method == http.MethodDelete
			if deleting && r.Header.Get("X-Agent-Confirm") != supplied {
				writeError(w, 409, gen.CONFLICT, "请先核对并确认本次删除。")
				return
			}
		}
		if read && key == "" {
			next.ServeHTTP(w, r)
			return
		}
		if items {
			// The page fetches its furniture separately. Never splice a different
			// layout revision into a freshly loaded set of walls.
			next.ServeHTTP(&editWriter{ResponseWriter: w, publish: func() bool {
				revision, err := repo.layoutRevision(r.Context())
				return err == nil && planRevision(key, revision) == supplied
			}}, r)
			return
		}
		sessions := s.editsFor(r.Context())
		sessions.mu.Lock()
		defer sessions.mu.Unlock()
		if key == "" {
			// Non-page clients keep their API contract. A simultaneous edit that
			// wins after this request began must still invalidate this write.
			revision, err := repo.layoutRevision(r.Context())
			if err != nil {
				writeError(w, 500, gen.INTERNAL, "读取户型版本失败")
				return
			}
			ctx, check := itemstore.WithLayoutRevision(r.Context(), revision)
			next.ServeHTTP(&editWriter{ResponseWriter: w, check: check}, r.WithContext(ctx))
			return
		}
		h := sessions.pages[key]
		var previous *layoutSnapshot
		if h != nil {
			previous = h.current
			h.touched = time.Now()
		}
		before, err := repo.captureLayout(r.Context(), previous)
		if err != nil {
			writeError(w, 500, gen.INTERNAL, "无法读取户型历史，请重试")
			return
		}
		revision := before.Revision()
		// Legacy demo clients use local, page-specific snapshots. Production
		// editors must return the opaque revision issued by their preceding read.
		legacy := s.options.Demo && supplied == ""
		if !read && ((!legacy && supplied != planRevision(key, revision)) || (legacy && (h == nil || !before.Same(h.current)))) {
			writeStaleLayout(w)
			return
		}
		rebased := h == nil || !before.Same(h.current) || (!legacy && h.revision != revision)
		if rebased {
			h = sessions.open(key, before)
		}
		describe := func() {
			if rebased && supplied != "" {
				w.Header().Set("X-Plan-History-Rebased", "1")
			}
			h.describe(w, key)
		}
		if read {
			next.ServeHTTP(&editWriter{ResponseWriter: w, publish: func() bool {
				after, err := repo.layoutRevision(r.Context())
				if err != nil || after != revision {
					return false
				}
				h.revision = revision
				describe()
				return true
			}}, r)
			return
		}
		ctx, check := itemstore.WithLayoutRevision(r.Context(), revision)
		next.ServeHTTP(&editWriter{ResponseWriter: w, check: check, publish: func() bool {
			readCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			defer cancel()
			after, err := repo.captureLayout(readCtx, before)
			if err != nil || after.Revision() != check.Revision() {
				// This edit committed. Do not attribute another replica's newer
				// work to its undo history or encourage replaying the write.
				delete(sessions.pages, key)
				w.Header().Set("X-Plan-History", "stale")
				return true
			}
			if !before.Same(after) {
				h.rememberRemoved(before, after)
				h.past = pushEdit(h.past, before)
				if r.URL.Path == "/api/agent/plan" || editor {
					h.agentDepth = min(h.agentDepth+1, len(h.past))
				} else {
					h.agentDepth = 0
				}
				h.future = nil
				h.current = after
			}
			h.revision = after.Revision()
			describe()
			return true
		}}, r.WithContext(ctx))
	})
}

func (s *Server) RestorePlanHistory(w http.ResponseWriter, r *http.Request) {
	if !requireAdmin(w, r) {
		return
	}
	var body gen.RestorePlanHistoryJSONBody
	if !decodeJSONBody(w, r, &body) {
		return
	}
	sessions := s.editsFor(r.Context())
	sessions.mu.Lock()
	defer sessions.mu.Unlock()
	key := pageKey(r)
	h := sessions.pages[key]
	store, ok := s.plan.(layoutStore)
	if !ok || h == nil {
		w.Header().Set("X-Plan-History", "stale")
		writeError(w, 409, gen.CONFLICT, "当前服务没有本页撤销记录，请重新读取户型")
		return
	}
	supplied := r.Header.Get("X-Plan-Revision")
	if supplied != "" || !s.options.Demo {
		revision, err := store.layoutRevision(r.Context())
		if err != nil || revision != h.revision || supplied != planRevision(key, revision) {
			writeStaleLayout(w)
			return
		}
	}
	actor, _ := AccountFrom(r.Context())
	agentUndo := r.Header.Get("X-Agent-Undo") == "1"
	if agentUndo && (body.Action != gen.Undo || !agentEnabled() || h.agentDepth == 0 || r.Header.Get("X-Agent-User") != actor.ID.String()) {
		writeError(w, 409, gen.CONFLICT, "最近一步不是当前页面的 Agent 编辑，已保留手动修改。")
		return
	}
	var target *layoutSnapshot
	switch body.Action {
	case gen.Undo:
		if n := len(h.past); n > 0 {
			target = h.past[n-1]
		}
	case gen.Redo:
		if n := len(h.future); n > 0 {
			target = h.future[n-1]
		}
	case gen.Reset:
		target = h.initial
	default:
		writeError(w, 400, gen.VALIDATIONFAILED, "未知的历史操作")
		return
	}
	if target == nil {
		writeError(w, 409, gen.CONFLICT, "没有可恢复的历史")
		return
	}
	if !target.Same(h.current) {
		ctx, check := itemstore.WithLayoutRevision(r.Context(), h.revision)
		current, err := store.restoreLayout(ctx, h.current, target)
		if writeBindingConflict(w, err) {
			return
		}
		if errors.Is(err, ErrPlanConflict) {
			w.Header().Set("X-Plan-History", "stale")
			writeError(w, 409, gen.CONFLICT, "其他页面已修改户型，未覆盖更改，请刷新页面")
			return
		}
		if err != nil {
			s.log.Error("恢复户型失败", "err", err)
			writeError(w, 500, gen.INTERNAL, "恢复失败，原户型和历史已保留")
			return
		}
		h.rememberRemoved(current, target)
		if agentUndo {
			h.agentDepth--
		} else {
			h.agentDepth = 0
		}
		switch body.Action {
		case gen.Undo:
			h.past = h.past[:len(h.past)-1]
			h.future = pushEdit(h.future, current)
		case gen.Redo:
			h.future = h.future[:len(h.future)-1]
			h.past = pushEdit(h.past, current)
		case gen.Reset:
			h.past = pushEdit(h.past, current)
			h.future = nil
		}
		h.current = target
		h.revision = check.Revision()
	}
	s.invalidateButlerWhitelist()
	h.touched = time.Now()
	h.describe(w, key)
	w.WriteHeader(http.StatusNoContent)
}
