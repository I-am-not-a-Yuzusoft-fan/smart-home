package api

import (
	"context"
	"errors"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/api/gen"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

// A green image can be started with Agent disabled. Changing the public flag
// or hiding the controls in the client never grants access to these routes.
func agentEnabled() bool {
	return os.Getenv("RELEASE_CHANNEL") == "latest" && os.Getenv("AGENT_ENABLED") == "true"
}

func agentReadPath(path string) bool {
	if path == "/api/agent" || path == "/api/agent/tick" || path == "/api/agent/dot/routines" || path == "/api/agent/skills" || path == "/api/agent/checkup" {
		return true
	}
	id, ok := strings.CutPrefix(path, "/api/agent/insights/")
	return ok && id != "" && !strings.Contains(id, "/")
}

// Admit polling reads before even the deployment check acquires a connection.
// The next handler checks the current deployment and session after the wait.
// Writes, including revocations and preview cancellation, never use these slots.
func (s *Server) limitAgentReads(next http.Handler) http.Handler {
	var reads requestSlots
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || !agentReadPath(r.URL.Path) {
			next.ServeHTTP(w, r)
			return
		}
		wait, cancel := context.WithTimeout(r.Context(), 1500*time.Millisecond)
		release, err := reads.acquire(wait)
		cancel()
		if err != nil {
			w.Header().Set("X-App-Build", s.buildID())
			w.Header().Set("Retry-After", "1")
			writeError(w, 503, gen.INTERNAL, "Agent 读取繁忙，请稍后刷新。")
			return
		}
		defer release()
		next.ServeHTTP(w, r)
	})
}

func (s *Server) registerAgent(r chi.Router) {
	if !agentEnabled() {
		return
	}
	r.Get("/api/agent", s.agent((*agentRequest).dashboard))
	r.Get("/api/agent/tick", s.agent((*agentRequest).tick))
	r.Get("/api/agent/skills", s.agent((*agentRequest).skills))
	r.Get("/api/agent/checkup", s.agent((*agentRequest).checkup))
	r.Get("/api/agent/insights/{id}", s.agent((*agentRequest).insights))
	r.Post("/api/agent/memory/{id}/respond", s.agent((*agentRequest).respond))
	r.Post("/api/agent/preview", s.agent((*agentRequest).previewLight))
	r.Delete("/api/agent/preview", s.agent((*agentRequest).cancelPreview))
	r.Post("/api/agent/confirm", s.agent((*agentRequest).confirmLight))
	r.Post("/api/agent/plan/preview", s.agent((*agentRequest).previewPlan))
	r.Post("/api/agent/plan", s.agent((*agentRequest).applyPlan))
	r.Post("/api/agent/infer", s.infer)
	r.Post("/api/agent/dot", s.agent((*agentRequest).dotEdit))
	r.Get("/api/agent/dot/routines", s.agent((*agentRequest).routineList))
	r.Post("/api/agent/dot/routines", s.agent((*agentRequest).routine))
	r.Post("/api/agent/dot/switch", s.agent((*agentRequest).dotSwitch))
	r.Put("/api/agent/tools", s.agent((*agentRequest).setTools))
	r.Put("/api/agent/memory/{id}", s.agent((*agentRequest).saveMemo))
	r.Delete("/api/agent", s.agent((*agentRequest).forget))
}

type agentTools struct {
	Enabled   bool `json:"enabled"`
	Inventory bool `json:"inventory"`
	Memory    bool `json:"memory"`
	Learn     bool `json:"learn"`
	Reminders bool `json:"reminders"`
	Lights    bool `json:"lights"`
	Trace     bool `json:"trace"`
	Import    bool `json:"import"`
	Dot       bool `json:"dot"`
	Control   bool `json:"control"`
	Physical  bool `json:"physical"`
	Schedule  bool `json:"schedule"`
}

type agentRequest struct {
	ctx        context.Context
	tx         pgx.Tx
	req        *http.Request
	w          http.ResponseWriter
	account    Account
	group      string
	user, home uuid.UUID
	now        time.Time
	revision   int64
	tools      agentTools
	entries    []dotEntry
	routines   []dotRoutine
	dotAction  *dotIntent
	retry      *confirmedRetry
	cloud      bool
	learnFrom  *time.Time
	// This is set only by the confirmation endpoint and dispatched AFTER a
	// successful commit has consumed its one-shot ticket.
	command *control.Command
}

type agentError struct {
	status  int
	code    gen.ErrorErrorCode
	message string
}

func (e *agentError) Error() string { return e.message }
func agentInvalid(msg string) error { return &agentError{400, gen.VALIDATIONFAILED, msg} }
func agentStale() error {
	return &agentError{409, gen.CONFLICT, "授权、状态或预览已更新，请重新读取并确认。"}
}
func agentDenied() error {
	return &agentError{403, gen.FORBIDDEN, "当前账号或 Agent 未获此项授权。"}
}
func agentMissing() error { return &agentError{404, gen.NOTFOUND, "找不到可用的物品。"} }

var agentBodyError = errors.New("invalid agent body")

func (a *agentRequest) decode(dst any) error {
	if !decodeJSONBody(a.w, a.req, dst) {
		return agentBodyError
	}
	return nil
}

// The identity headers are an expected identity, not a source of authority.
// A tab that still shows A's reminders cannot silently write as a new login B.
func (s *Server) agent(fn func(*agentRequest) (any, error)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		actor, ok := AccountFrom(r.Context())
		if !ok || actor.HouseholdID == nil || *actor.HouseholdID == uuid.Nil ||
			*actor.HouseholdID != store.HouseholdFrom(r.Context()) ||
			actor.ID.String() != r.Header.Get("X-Agent-User") || actor.HouseholdID.String() != r.Header.Get("X-Agent-Home") ||
			actor.AccessRevision == "" || actor.AccessRevision != r.Header.Get("X-Agent-Access") ||
			store.Restricted(r.Context()) {
			writeError(w, 403, gen.FORBIDDEN, "当前身份无法使用此功能，请重新登录核对。")
			return
		}
		accounts, ok := s.accounts.(*PGAccounts)
		if !ok || accounts.pool == nil {
			writeError(w, 503, gen.INTERNAL, "Agent 存储未就绪。")
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 6*time.Second)
		defer cancel()
		opts := pgx.TxOptions{}
		if r.Method == http.MethodGet {
			opts = pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}
		}
		tx, err := accounts.pool.BeginTx(ctx, opts)
		if err != nil {
			writeError(w, 503, gen.INTERNAL, "Agent 暂时不可用，请稍后重试。")
			return
		}
		defer func() { _ = tx.Rollback(ctx) }()
		a := &agentRequest{ctx: ctx, tx: tx, req: r, w: w, account: actor, user: uuid.UUID(actor.ID), home: *actor.HouseholdID, group: s.options.Group}
		var result any
		a.cloud = s.options.AllowCloudDevices
		if err = a.load(); err == nil {
			result, err = fn(a)
		}
		if err == nil {
			err = tx.Commit(ctx)
		}
		if err != nil {
			var problem *agentError
			switch {
			case errors.Is(err, agentBodyError):
			case errors.As(err, &problem):
				writeError(w, problem.status, problem.code, problem.message)
			default:
				// Never log note contents, image data, or raw PostgreSQL parameter errors.
				s.log.WarnContext(ctx, "Agent 操作未完成", "method", r.Method, "route", chi.RouteContext(r.Context()).RoutePattern())
				writeError(w, 503, gen.INTERNAL, "Agent 读取或保存失败，请重新核对。")
			}
			return
		}
		// Release the transaction, connection and profile locks before any model I/O.
		if job, ok := result.(*inferenceJob); ok {
			s.runInference(w, r, accounts, job)
			return
		}
		if a.command != nil {
			command := a.command
			command.BeforeDispatch = func(ctx context.Context) error {
				if !agentEnabled() || !s.Active(ctx) {
					return agentDenied()
				}
				if err := s.Authorize(ctx, a.user, command.ItemID, command.CapabilityKey, command.Value); err != nil {
					return agentDenied()
				}
				// A profile change or withdrawal made while waiting for a device
				// lease must also cancel the previously confirmed action.
				var valid bool
				if a.dotAction != nil {
					if retry := a.retry; retry != nil {
						if !time.Now().Before(retry.before) {
							return agentStale()
						}
						if err := s.authorizeRoutine(ctx, &retry.dispatch, a.user, command.ItemID, command.CapabilityKey, command.Value); err != nil {
							return err
						}
					}
					return a.checkDotDispatch(ctx, accounts.pool)
				}
				err := accounts.pool.QueryRow(ctx, `SELECT EXISTS (
				    SELECT 1 FROM agent_profile p JOIN agent_memo m USING(owner_id, household_id)
				    WHERE p.owner_id=$1 AND p.household_id=$2 AND p.revision=$3
				    AND p.tools @> '{"enabled":true,"lights":true}'::jsonb
				    AND m.item_id=$4 AND m.target_on=$5)`, a.user, a.home, a.revision, command.ItemID, command.Value).Scan(&valid)
				if err != nil || !valid {
					return agentDenied()
				}
				return nil
			}
			receipt, dispatchErr := s.dispatchChecked(r.Context(), *command)
			if a.retry != nil {
				s.finishRetry(r.Context(), a.retry, dispatchErr)
			}
			if err := dispatchErr; err != nil {
				var ce *control.CommandError
				if errors.Is(err, control.ErrForbidden) {
					writeError(w, 403, gen.FORBIDDEN, "当前权限无法执行，请刷新并核对授权。")
				} else if errors.As(err, &ce) && ce.Code != "DEVICE_TIMEOUT" {
					writeError(w, 409, gen.CONFLICT, ce.Message)
				} else {
					writeError(w, 503, gen.INTERNAL, "结果待核实，请查看设备当前状态，不要重复操作。")
				}
				return
			}
			result = gen.CommandResult{RequestId: receipt.RequestID, Status: gen.CommandResultStatusOk,
				Value: receipt.Value, Verified: &receipt.Verified, Observation: receipt.Observation}
		}
		writeJSON(w, 200, result)
	}
}

func (a *agentRequest) load() error {
	write := a.req.Method != http.MethodGet
	if write && a.group != "" {
		// Serialize the commit with deployment_guard's switch and pause trigger.
		var active bool
		if err := a.tx.QueryRow(a.ctx, `SELECT active_channel='latest' AND group_id=$1 FROM deployment_guard
				WHERE singleton FOR SHARE`, a.group).Scan(&active); err != nil || !active {
			return agentDenied()
		}
	}
	const actor = ` FROM app_user u JOIN household h ON h.id=u.household_id `
	const scope = ` WHERE u.id=$1 AND u.household_id=$2 AND u.role=$3 AND u.access_revision::text=$4
	      AND NOT (u.access_policy @> '{"restricted":true}'::jsonb)`
	var homeZone string
	var err error
	if write {
		// Writers must lock the actor first. A separate statement below reads
		// the newest profile after any writer we waited for has committed.
		const lock = "SELECT h.time_zone" + actor + scope + " FOR NO KEY UPDATE OF u"
		err = a.tx.QueryRow(a.ctx, lock, a.user, a.home, a.account.Role, a.account.AccessRevision).Scan(&homeZone)
	} else {
		// GET already uses one repeatable-read snapshot. Fetch the same scope
		// and only this user's profile in a single round trip. An absent profile
		// means revision zero with every tool off.
		const read = `SELECT h.time_zone,COALESCE(p.revision,0),COALESCE(p.tools,'{}'::jsonb),p.learn_from,COALESCE(p.tools->'dotEntries','[]'::jsonb),COALESCE(p.tools->'dotRoutines','[]'::jsonb)` +
			actor + ` LEFT JOIN agent_profile p ON p.owner_id=u.id AND p.household_id=u.household_id ` + scope
		err = a.tx.QueryRow(a.ctx, read, a.user, a.home, a.account.Role, a.account.AccessRevision).
			Scan(&homeZone, &a.revision, &a.tools, &a.learnFrom, &a.entries, &a.routines)
	}
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return agentDenied()
		}
		return err
	}
	zone, err := time.LoadLocation(homeZone)
	if err != nil || homeZone == "" || homeZone != a.account.TimeZone {
		return agentDenied()
	}
	a.now = time.Now().In(zone)
	if !write {
		return nil
	}
	err = a.tx.QueryRow(a.ctx, `SELECT revision,tools,learn_from,COALESCE(tools->'dotEntries','[]'::jsonb),COALESCE(tools->'dotRoutines','[]'::jsonb) FROM agent_profile WHERE owner_id=$1 AND household_id=$2 FOR UPDATE`, a.user, a.home).
		Scan(&a.revision, &a.tools, &a.learnFrom, &a.entries, &a.routines)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	revision, err := strconv.ParseInt(a.req.Header.Get("X-Agent-Revision"), 10, 64)
	if err != nil || revision != a.revision {
		return agentStale()
	}
	// A full-editor grant belongs to one authenticated request. Never persist it
	// into the user's tools, memories, automation or physical-device permissions.
	if a.req.Header.Get("X-Agent-Editor") == "1" {
		path := a.req.URL.Path
		if a.account.Role != "admin" || !agentEnabled() || (path != "/api/agent/plan" && path != "/api/agent/plan/preview" && path != "/api/agent/infer") {
			return agentDenied()
		}
		if path == "/api/agent/plan/preview" && a.revision == 0 {
			if _, err := a.tx.Exec(a.ctx, "INSERT INTO agent_profile(owner_id,household_id) VALUES($1,$2) ON CONFLICT DO NOTHING", a.user, a.home); err != nil {
				return err
			}
		}
		a.tools.Enabled, a.tools.Trace, a.tools.Import, a.tools.Inventory = true, true, true, true
	}
	return nil
}

func (a *agentRequest) setTools() (any, error) {
	var tools *agentTools
	if err := a.decode(&tools); err != nil {
		return nil, err
	}
	if tools == nil {
		return nil, agentInvalid("请选择工具授权。")
	}
	if (tools.Trace || tools.Import || tools.Schedule) && a.account.Role != "admin" {
		return nil, agentDenied()
	}
	if tools.Schedule && (!tools.Dot || !tools.Inventory) || tools.Import && !tools.Trace || tools.Control && (!tools.Dot || !tools.Inventory) || tools.Physical && !tools.Control {
		return nil, agentInvalid("请先启用对应的识图、Dot 或物品读取权限。")
	}
	if tools.Memory && !tools.Inventory || tools.Learn && !tools.Inventory ||
		tools.Reminders && !tools.Memory || tools.Lights && !tools.Reminders {
		return nil, agentInvalid("请先授权清单、记忆及对应的提醒工具。")
	}
	if !tools.Enabled || !tools.Learn {
		a.learnFrom = nil
	} else if a.learnFrom == nil {
		a.learnFrom = &a.now
	}
	// Tool revocation deletes the dependent data. Pausing with the same grants
	// leaves notes intact and creates a fresh learning window when re-enabled.
	if !tools.Memory && !tools.Learn {
		if _, err := a.tx.Exec(a.ctx, "DELETE FROM agent_memo WHERE owner_id=$1 AND household_id=$2", a.user, a.home); err != nil {
			return nil, err
		}
	} else {
		if _, err := a.tx.Exec(a.ctx, `UPDATE agent_memo SET
            note=CASE WHEN $3 THEN note ELSE '' END,
            remind_minute=CASE WHEN $4 THEN remind_minute END,
            done_date=CASE WHEN $4 THEN done_date END,
            snooze_until=CASE WHEN $4 THEN snooze_until END,
            target_on=CASE WHEN $5 THEN target_on END,
            learn_after=CASE WHEN $6 THEN learn_after END,
            muted=muted AND $6 WHERE owner_id=$1 AND household_id=$2`,
			a.user, a.home, tools.Memory, tools.Reminders, tools.Lights, tools.Learn); err != nil {
			return nil, err
		}
	}
	// Pause is reversible. Revoking a data grant really removes the corresponding data.
	if !tools.Memory {
		a.entries = nil
	} else if !tools.Reminders {
		kept := a.entries[:0]
		for _, entry := range a.entries {
			if entry.Minute == nil {
				kept = append(kept, entry)
			}
		}
		a.entries = kept
	}
	// The release trigger disables the profile but leaves its previous
	// per-tool flags intact. A fresh opt-in must not republish old jobs.
	for n := range a.routines {
		if !a.tools.Enabled || !tools.Enabled || !tools.Dot || !tools.Inventory || !tools.Schedule || (a.routines[n].Physical && !tools.Physical) {
			a.routines[n].Paused = true
		}
	}
	a.tools = *tools
	return a.save()
}

func (a *agentRequest) forget() (any, error) {
	if _, err := a.tx.Exec(a.ctx, "DELETE FROM agent_memo WHERE owner_id=$1 AND household_id=$2", a.user, a.home); err != nil {
		return nil, err
	}
	a.tools = agentTools{}
	a.routines = nil
	a.entries = nil
	a.learnFrom = nil
	return a.save()
}

func (a *agentRequest) save() (any, error) {
	a.revision++
	// Internal JSON stays out of the grant API. A client can never replace its journal via PUT /tools.
	type privateProfile struct {
		agentTools
		Entries  []dotEntry   `json:"dotEntries,omitempty"`
		Routines []dotRoutine `json:"dotRoutines,omitempty"`
	}
	_, err := a.tx.Exec(a.ctx, `INSERT INTO agent_profile(owner_id,household_id,revision,tools,learn_from)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT(owner_id,household_id) DO UPDATE
        SET revision=EXCLUDED.revision,tools=EXCLUDED.tools,learn_from=EXCLUDED.learn_from,
            pending_id=NULL,pending_until=NULL,pending_digest=NULL`, a.user, a.home, a.revision, privateProfile{a.tools, a.entries, a.routines}, a.learnFrom)
	if err != nil {
		return nil, err
	}
	return a.dashboard()
}
