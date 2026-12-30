package api

import (
	"context"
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

func (h *editHistory) describe(w http.ResponseWriter) {
	w.Header().Set("X-Plan-History", fmt.Sprintf(`{"undo":%d,"redo":%d,"dirty":%t}`, len(h.past), len(h.future), !h.current.Same(h.initial)))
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
	h := &editHistory{initial: initial, current: initial, touched: time.Now()}
	sessions.pages[key] = h
	return h
}

func layoutWrite(r *http.Request) bool {
	if r.Method == http.MethodGet || r.Method == http.MethodHead {
		return false
	}
	path := r.URL.Path
	if path == "/api/plan" || path == "/api/plan/underlay" || path == "/api/plan/selection" || path == "/api/agent/plan" {
		return true
	}
	for _, prefix := range []string{"/api/walls", "/api/openings", "/api/rooms", "/api/items"} {
		if path == prefix || (strings.HasPrefix(path, prefix+"/") && !strings.Contains(path[len(prefix)+1:], "/")) {
			return true
		}
	}
	return false
}

// 写请求的状态码确定后、发出响应头前，记录已提交的布局；失败与幂等写入不占一步。
type editWriter struct {
	http.ResponseWriter
	commit func()
}

func (w *editWriter) WriteHeader(status int) {
	if w.commit != nil && status >= 200 && status < 300 {
		w.commit()
	}
	w.commit = nil
	w.ResponseWriter.WriteHeader(status)
}
func (w *editWriter) Write(data []byte) (int, error) {
	if w.commit != nil {
		w.WriteHeader(http.StatusOK)
	}
	return w.ResponseWriter.Write(data)
}

func (s *Server) trackEdits(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		read := r.Method == http.MethodGet && r.URL.Path == "/api/plan"
		key := pageKey(r)
		store, ok := s.plan.(layoutStore)
		if !ok || !(read && key != "" || layoutWrite(r)) {
			next.ServeHTTP(w, r)
			return
		}
		sessions := s.editsFor(r.Context())
		sessions.mu.Lock()
		defer sessions.mu.Unlock()
		if key == "" {
			next.ServeHTTP(w, r)
			return
		}
		h := sessions.pages[key]
		var previous *layoutSnapshot
		if h != nil {
			previous = h.current
			h.touched = time.Now()
		}
		before, err := store.captureLayout(r.Context(), previous)
		if err != nil {
			writeError(w, 500, gen.INTERNAL, "无法读取户型历史，请重试")
			return
		}
		if read {
			if h == nil {
				h = sessions.open(key, before)
			}
			if h.current.Same(before) {
				h.describe(w)
			} else {
				w.Header().Set("X-Plan-History", "stale")
			}
			next.ServeHTTP(w, r)
			return
		}
		if h == nil || !before.Same(h.current) {
			w.Header().Set("X-Plan-History", "stale")
			writeError(w, 409, gen.CONFLICT, "页面历史已失效或户型已在别处修改，请刷新页面后编辑")
			return
		}
		next.ServeHTTP(&editWriter{ResponseWriter: w, commit: func() {
			ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 5*time.Second)
			defer cancel()
			after, err := store.captureLayout(ctx, before)
			if err != nil {
				w.Header().Set("X-Plan-History", "stale")
				return
			}
			if !before.Same(after) {
				h.rememberRemoved(before, after)
				h.past = pushEdit(h.past, before)
				h.future = nil
				h.current = after
			}
			h.describe(w)
		}}, r)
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
	h := sessions.pages[pageKey(r)]
	store, ok := s.plan.(layoutStore)
	if !ok || h == nil {
		w.Header().Set("X-Plan-History", "stale")
		writeError(w, 409, gen.CONFLICT, "找不到本次页面的历史，请刷新页面")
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
		current, err := store.restoreLayout(r.Context(), h.current, target)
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
	}
	s.invalidateButlerWhitelist()
	h.touched = time.Now()
	h.describe(w)
	w.WriteHeader(http.StatusNoContent)
}
