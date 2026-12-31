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
	var initialized bool
	if err := db.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM deployment_guard WHERE singleton)").Scan(&initialized); err != nil {
		return err
	}
	if !initialized {
		if _, err := db.Exec(ctx, `INSERT INTO deployment_guard(singleton,group_id,active_channel) VALUES(true,$1,'stable') ON CONFLICT DO NOTHING`, s.options.Group); err != nil {
			return err
		}
	}
	var count int
	if err := db.QueryRow(ctx, "SELECT count(*) FROM household WHERE id<>'00000000-0000-4000-8000-000000000001'").Scan(&count); err != nil {
		return err
	}
	if count > 3 {
		return errors.New("数据库家庭数超过本组上线范围，请先拆分部署")
	}
	_, err := s.deploymentStatus(ctx)
	return err
}

type activationKey struct{}

func (s *Server) deploymentStatus(ctx context.Context) (bool, error) {
	active, stamp, err := s.deploymentPeriod(ctx)
	original, ok := ctx.Value(activationKey{}).(int64)
	return active && (!ok || original == stamp), err
}

func (s *Server) deploymentPeriod(ctx context.Context) (bool, int64, error) {
	if s.options.Group == "" {
		return s.options.Demo, 0, nil
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	var matches, active bool
	var stamp int64
	if err := s.db().QueryRow(ctx, `SELECT group_id=$1,active_channel=$2,activation FROM deployment_guard WHERE singleton`, s.options.Group, s.options.Channel).Scan(&matches, &active, &stamp); err != nil {
		return false, 0, err
	}
	if !matches {
		return false, 0, errors.New("部署组与数据库不匹配")
	}
	return active, stamp, nil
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
		e := s.db().QueryRow(ctx, `SELECT to_regclass('login_session') IS NOT NULL AND to_regclass('action_preview') IS NOT NULL AND to_regclass('control_device') IS NOT NULL AND to_regclass('household_event') IS NOT NULL
            AND to_regclass('request_window') IS NOT NULL
            AND EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='room_name'::regclass AND attname='boundary_wall_ids'
                AND atttypid='uuid[]'::regtype AND NOT attisdropped)
            AND EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='item_type'::regclass AND attname='mijia_identity'
                AND atttypid='boolean'::regtype AND attnotnull AND NOT attisdropped)
            AND EXISTS(SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('mijia_link_owner') AND indrelid='item'::regclass
                AND indisunique AND indisvalid AND indisready)
            AND EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid='item'::regclass AND tgname='require_mijia_identity'
                AND tgenabled IN ('O','A'))
            AND EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid='item_type'::regclass AND tgname='keep_mijia_identity_template'
                AND tgenabled IN ('O','A'))
            AND (NOT $1::boolean OR (to_regclass('agent_profile') IS NOT NULL AND to_regclass('agent_memo') IS NOT NULL))
            AND EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='plan_meta'::regclass AND attname='layout_revision' AND NOT attisdropped)
            AND EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='app_user'::regclass AND attname='panel' AND NOT attisdropped)`, agentEnabled()).Scan(&ok)
		ready = e == nil && ok
	}
	active, e := s.deploymentStatus(ctx)
	if !ready || e != nil {
		writeError(w, 503, gen.INTERNAL, "数据库或迁移尚未就绪")
		return
	}
	writeJSON(w, 200, map[string]any{"ready": true, "active": active, "channel": s.options.Channel, "version": s.version, "buildId": s.buildID()})
}

func (s *Server) buildID() string {
	if s.options.BuildID != "" {
		return s.options.BuildID
	}
	return s.version
}

func (s *Server) guardDeployment(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := r.URL.Path
		w.Header().Set("X-App-Build", s.buildID())
		if build := r.Header.Get("X-App-Build"); build != "" && build != s.buildID() && strings.HasPrefix(path, "/api/") && path != "/api/auth/logout" && path != "/api/auth/logout-all" && path != "/api/public/config" {
			writeError(w, 409, gen.CONFLICT, "版本已更新，请刷新页面并核对状态。旧操作不会自动重试。")
			return
		}
		if s.options.Group != "" && (strings.HasPrefix(path, "/api/") || strings.HasPrefix(path, "/ws/")) && path != "/api/readyz" && path != "/api/healthz" && path != "/api/public/config" {
			active, stamp, e := s.deploymentPeriod(r.Context())
			if !active || e != nil {
				w.Header().Set("Retry-After", "5")
				writeError(w, 503, gen.INTERNAL, "服务正在切换或暂时无法确认部署状态，请稍后刷新。")
				return
			}
			r = r.WithContext(context.WithValue(r.Context(), activationKey{}, stamp))
		}
		next.ServeHTTP(w, r)
	})
}
