package api

import (
	"context"
	"errors"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
	"net/http"
	"strings"
	"time"
)

// BindDeployment ties a database to a single micro-deployment. A newly
// installed database starts on the stable channel, even if green starts first.
func (s *Server) BindDeployment(ctx context.Context) error {
	if s.options.Group == "" {
		if s.options.Demo {
			return nil
		}
		return errors.New("必须配置微型部署组")
	}
	db := s.db()
	if db == nil {
		return errors.New("部署需要 PostgreSQL")
	}
	if _, err := db.Exec(ctx, `INSERT INTO deployment_guard(singleton,group_id,active_channel) VALUES(true,$1,'stable') ON CONFLICT DO NOTHING`, s.options.Group); err != nil {
		return err
	}
	_, err := s.deploymentStatus(ctx)
	return err
}

func (s *Server) deploymentStatus(ctx context.Context) (bool, error) {
	if s.options.Group == "" {
		return s.options.Demo, nil
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	var matches, active bool
	if err := s.db().QueryRow(ctx, `SELECT group_id=$1,active_channel=$2 FROM deployment_guard WHERE singleton`, s.options.Group, s.options.Channel).Scan(&matches, &active); err != nil {
		return false, err
	}
	if !matches {
		return false, errors.New("部署组与数据库不匹配")
	}
	return active, nil
}

// Active also gates device dispatch, background sampling and existing sockets.
func (s *Server) Active(ctx context.Context) bool {
	active, e := s.deploymentStatus(ctx)
	return active && e == nil
}

func (s *Server) readiness(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	ready := s.db() != nil
	if ready {
		var ok bool
		e := s.db().QueryRow(ctx, `SELECT to_regclass('login_session') IS NOT NULL AND to_regclass('action_preview') IS NOT NULL AND to_regclass('control_device') IS NOT NULL AND to_regclass('household_event') IS NOT NULL`).Scan(&ok)
		ready = e == nil && ok
	}
	active, e := s.deploymentStatus(ctx)
	if !ready || e != nil {
		writeError(w, 503, gen.INTERNAL, "数据库或迁移尚未就绪")
		return
	}
	writeJSON(w, 200, map[string]any{"ready": true, "active": active, "channel": s.options.Channel, "version": s.version})
}

func (s *Server) guardDeployment(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := r.URL.Path
		if s.options.Group != "" && (strings.HasPrefix(path, "/api/") || strings.HasPrefix(path, "/ws/")) && path != "/api/readyz" && path != "/api/healthz" && path != "/api/public/config" && !s.Active(r.Context()) {
			w.Header().Set("Retry-After", "5")
			writeError(w, 503, gen.INTERNAL, "服务正在切换或暂时无法确认部署状态，请稍后刷新。")
			return
		}
		next.ServeHTTP(w, r)
	})
}
