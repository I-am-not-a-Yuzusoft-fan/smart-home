package api

import (
	"context"
	"net/http"
	"strconv"
	"time"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

// A single upsert allocates one slot across replicas. Windows start on the
// first request and never slide on a refusal. The database owns the clock.
func (s *Server) reserveBudget(ctx context.Context, db *pgxpool.Pool, bucket string, subject uuid.UUID, ceiling int, window time.Duration) (int, error) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	release, err := s.budgetSlots.acquire(ctx)
	if err != nil {
		return 0, err
	}
	defer release()
	var wait int
	err = db.QueryRow(ctx, `INSERT INTO request_window AS w (bucket,subject,renew_at,used)
        VALUES ($1,$2,statement_timestamp()+$3::int*interval '1 second',1)
        ON CONFLICT(bucket,subject) DO UPDATE SET
        used=CASE WHEN w.renew_at<=statement_timestamp() THEN 1 ELSE least(w.used+1,$4::int+1) END,
        renew_at=CASE WHEN w.renew_at<=statement_timestamp() THEN excluded.renew_at ELSE w.renew_at END
        RETURNING CASE WHEN used<=$4 THEN 0 ELSE greatest(1,ceil(extract(epoch FROM (renew_at-clock_timestamp())))::int) END`,
		bucket, subject, int(window/time.Second), ceiling).Scan(&wait)
	return wait, err
}

func (s *Server) takeBudget(w http.ResponseWriter, r *http.Request, bucket string, subject uuid.UUID, n int, d time.Duration) bool {
	if s.options.Group == "" {
		return true
	} // standalone demo, per-process safety net only
	wait, err := s.reserveBudget(r.Context(), s.db(), bucket, subject, n, d)
	if err != nil {
		writeError(w, 503, gen.INTERNAL, "暂时不能核验操作额度，请稍后重试")
		return false
	}
	if wait > 0 {
		w.Header().Set("Retry-After", strconv.Itoa(wait))
		message := "操作过于频繁，请在 " + strconv.Itoa(wait) + " 秒后再试"
		if bucket == "external" {
			message = "本家庭的外部模型请求已达限额，请改用本地解析。手动控制不受影响。"
		}
		writeError(w, 429, gen.FORBIDDEN, message)
		return false
	}
	return true
}

// A deployment-wide ceiling limits expensive anonymous work even if callers
// change network or replica. Authenticated activities are charged separately.
func (s *Server) sharedBudget(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && s.options.Group != "" {
			limit := 0
			subject := uuid.Nil
			if a, ok := AccountFrom(r.Context()); ok {
				subject = a.ID
			}
			switch r.URL.Path {
			case "/api/auth/login":
				limit = 60
			case "/api/auth/register":
				limit = 18
			case "/api/auth/panel":
				limit = 30
			case "/api/household/bind", "/api/household/invites", "/api/household/panels":
				limit = 12
			case "/api/panel":
				limit = 24
			case "/api/butler/probe":
				limit = 6
			case "/api/agent/infer":
				limit = 12
			case "/api/butler/parse":
				limit = 45
			}
			if limit > 0 && !s.takeBudget(w, r, r.URL.Path, subject, limit, time.Minute) {
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) externalBudget(w http.ResponseWriter, r *http.Request) bool {
	if s.options.Group == "" {
		return true
	}
	a, ok := AccountFrom(r.Context())
	if !ok || a.HouseholdID == nil || a.Policy.Restricted || a.Panel {
		writeError(w, 403, gen.FORBIDDEN, "当前身份不可使用外部模型")
		return false
	}
	// A fixed number of requests is a guardrail, not a monetary cap.
	return s.takeBudget(w, r, "external", *a.HouseholdID, 120, 24*time.Hour)
}
