package api

import (
	"context"
	"errors"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/policy"
)

// The reason is an observation of one rejected step, never a grant. Keep
// raw driver errors, other users' identities and command tokens out of chat.
type routineBlock struct {
	Code        string     `json:"code"`
	Until       *time.Time `json:"until,omitempty"`
	RetryBefore *time.Time `json:"retryBefore,omitempty"`
}

var errRoutineReading = errors.New("routine reading unavailable")

func rejectionCause(err error, r dotRoutine, now time.Time) *routineBlock {
	var guard *control.GuardConflict
	var cmd *control.CommandError
	var denied *agentError
	switch {
	case errors.As(err, &guard):
		if guard.ExplicitHold {
			return &routineBlock{Code: "protected"}
		}
		if guard.OwnManualAt == nil {
			return &routineBlock{Code: "manual_protected"}
		}
		until := guard.OwnManualAt.Add(policy.DefaultYieldWindow).UTC()
		block := &routineBlock{Code: "manual_yield", Until: &until}
		if deadline, ok := retryDeadline(r, now, until); ok {
			block.RetryBefore = &deadline
		}
		return block
	case errors.Is(err, errRoutineReading):
		return &routineBlock{Code: "reading"}
	case errors.Is(err, control.ErrForbidden), errors.As(err, &denied):
		return &routineBlock{Code: "authorization"}
	case errors.As(err, &cmd):
		switch cmd.Code {
		case "DEVICE_TIMEOUT":
			return &routineBlock{Code: "unverified"}
		case "DEVICE_UNAVAILABLE":
			return &routineBlock{Code: "unavailable"}
		case "CONFLICT":
			return &routineBlock{Code: "conflict"}
		}
	}
	return &routineBlock{Code: "unknown"}
}

// A stale open request must never outlive its scheduled close. Use household
// civil minutes for ordering and an absolute deadline for the actual ticket.
func retryDeadline(r dotRoutine, now, until time.Time) (time.Time, bool) {
	if r.LastDate != now.Format(time.DateOnly) || r.LastSlot < 0 || r.LastSlot >= 1440 || r.Completed < 0 || r.Completed >= len(r.Actions) {
		return time.Time{}, false
	}
	slot := now.Hour()*60 + now.Minute()
	end := min(r.LastSlot+15, 1440)
	for _, step := range r.Actions[r.Completed+1:] {
		if step.Minute == nil || *step.Minute < r.LastSlot {
			return time.Time{}, false
		}
		if *step.Minute > r.LastSlot {
			end = min(end, *step.Minute)
		}
	}
	if slot < r.LastSlot || slot >= end || !now.Before(until) {
		return time.Time{}, false
	}
	limit := now.Truncate(time.Minute).Add(time.Duration(end-slot) * time.Minute)
	if until.Before(limit) {
		limit = until
	}
	return limit.UTC(), true
}

type retryRef struct {
	ID   uuid.UUID `json:"id"`
	Date string    `json:"date"`
	Step *int      `json:"step"`
}

type confirmedRetry struct {
	dispatch dotDispatch
	before   time.Time
	manualAt time.Time
}

// Only the logged-in publisher may request a preview of this particular
// failure. Re-check on confirmation, even if the profile revision is unchanged:
// scheduling progress and manual control don't increment that revision.
func (a *agentRequest) verifyRetry(ref *retryRef, item agentItem, key string, value any) (*confirmedRetry, error) {
	if !a.canManageRoutines() || !a.tools.Schedule || !a.tools.Control {
		return nil, agentDenied()
	}
	index := slices.IndexFunc(a.routines, func(r dotRoutine) bool { return r.ID == ref.ID })
	if index < 0 || ref.Step == nil || !item.Schedulable {
		return nil, agentStale()
	}
	r := a.routines[index]
	step := *ref.Step
	b := r.Block
	if r.Paused || r.Status != "blocked" || r.LastDate != ref.Date || r.Zone != a.account.TimeZone || r.Access != a.account.AccessRevision ||
		step != r.Completed || step < 0 || step >= len(r.Actions) || len(r.Targets) != len(r.Actions) ||
		b == nil || b.Code != "manual_yield" || b.Until == nil || b.RetryBefore == nil || !a.now.Before(*b.RetryBefore) {
		return nil, agentStale()
	}
	end, ok := retryDeadline(r, a.now, *b.Until)
	action, target := r.Actions[step], r.Targets[step]
	if !ok || end.Before(*b.RetryBefore) || action.Minute == nil || action.On == nil || *action.Minute != r.LastSlot ||
		action.Item != item.ID || target.Type != item.TypeKey || target.Room != item.Room || target.Name != item.Name ||
		item.TypeKey == "mijia_desk_lamp" && (!r.Physical || !a.cloud || !a.tools.Physical) {
		return nil, agentStale()
	}
	owner := scheduledOwner{a.user, a.home, r.Access, r.Zone}
	d := dotDispatch{job: routineJob{owner, r, index}, step: step}
	if expected, want := d.command(); expected != key || want != value {
		return nil, agentStale()
	}
	var valid bool
	err := a.tx.QueryRow(a.ctx, `SELECT EXISTS(SELECT 1 FROM item i
        JOIN item_type t ON t.key=i.type_key
        LEFT JOIN room_name r ON r.household_id=i.household_id AND r.polygon_hash=i.room_hash
        JOIN control_guard g ON g.item_id=i.id
        WHERE i.household_id=$1 AND i.id=$2 AND g.capability_key=$3 AND g.manual_owner=$4
        AND g.manual_at=$5 AND (g.hold_until IS NULL OR g.hold_until<=clock_timestamp())
        AND `+routineStamp+`=$6)`, a.home, item.ID, key, a.user, b.Until.Add(-policy.DefaultYieldWindow), target.Stamp).Scan(&valid)
	if err != nil {
		return nil, err
	}
	if !valid {
		return nil, agentStale()
	}
	return &confirmedRetry{d, *b.RetryBefore, b.Until.Add(-policy.DefaultYieldWindow)}, nil
}

// Consume the one-shot approval and claim the step in the SAME transaction.
// There is no automatic retry after a crash, a missing receipt or a timeout.
func (a *agentRequest) claimRetry(retry *confirmedRetry) error {
	j := &retry.dispatch.job
	next := j.task
	next.Status, next.Block = "running", nil
	ok, err := swapOccurrence(a.ctx, a.tx, j, next)
	if err != nil {
		return err
	}
	if !ok {
		return agentStale()
	}
	a.retry = retry
	return nil
}

func (s *Server) finishRetry(ctx context.Context, retry *confirmedRetry, dispatchErr error) {
	finish, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancel()
	j := &retry.dispatch.job
	next := j.task
	if dispatchErr != nil {
		next.Status = "blocked"
		next.Block = rejectionCause(dispatchErr, next, time.Now())
		// A failed human decision must never re-arm its own confirmation.
		next.Block.RetryBefore = nil
	} else {
		next.Status = "ok"
		next.Recovered = append(slices.Clone(next.Recovered), next.Completed)
		next.Completed++
		// A simultaneous sibling was not part of the user's confirmation.
		// Never claim it succeeded or dispatch it late.
		if next.Completed < len(next.Actions) && *next.Actions[next.Completed].Minute == next.LastSlot {
			next.Status = "missed"
		}
	}
	// A concurrent pause, delete or replacement wins over this old occurrence.
	if _, err := s.storeOccurrence(finish, j, next); err != nil {
		s.log.WarnContext(finish, "Dot 补执行回执未写入任务进度，请核对命令记录")
	}
}
