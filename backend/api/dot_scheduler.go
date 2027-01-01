package api

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

const runnableProfile = `p.tools @> '{"enabled":true,"dot":true,"inventory":true,"schedule":true}'::jsonb
	AND u.role='admin' AND NOT u.panel AND NOT (u.access_policy @> '{"restricted":true}'::jsonb)
	AND u.household_id=p.household_id AND u.id=p.owner_id`

type scheduledOwner struct {
	user, home   uuid.UUID
	access, zone string
}
type routineJob struct {
	scheduledOwner
	task  dotRoutine
	index int
}
type dotDispatchKey struct{}
type dotDispatch struct {
	job  routineJob
	step int
}

func (d dotDispatch) command() (string, any) {
	r := d.job.task
	on := *r.Actions[d.step].On
	if key := r.Targets[d.step].Type; key == "smart_window" || key == "curtain" {
		if on {
			return "position", float64(100)
		}
		return "position", float64(0)
	}
	return "on", on
}

// A published routine is not a login session. Only the scheduler can construct
// this private context, for exactly one claimed step, actor, home and value.
// Re-read consent at admission and again at the command handler's dispatch gate.
func (s *Server) authorizeRoutine(ctx context.Context, d *dotDispatch, actor, item uuid.UUID, capability string, value any) error {
	j := d.job
	action, target := j.task.Actions[d.step], j.task.Targets[d.step]
	key, want := d.command()
	physical := target.Type == "mijia_desk_lamp"
	if !agentEnabled() || s.options.Channel != "latest" || !s.Active(ctx) || j.user != actor || store.HouseholdFrom(ctx) != j.home ||
		action.Item != item || capability != key || want != value || !(routineType(target.Type) || physical && j.task.Physical && s.options.AllowCloudDevices) || j.task.Paused || j.task.Status != "running" || *action.Minute != j.task.LastSlot {
		return agentDenied()
	}
	var valid bool
	err := s.db().QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM agent_profile p
		JOIN app_user u ON u.id=p.owner_id JOIN household h ON h.id=p.household_id
		JOIN item i ON i.household_id=p.household_id JOIN item_type t ON t.key=i.type_key
		LEFT JOIN room_name r ON r.household_id=i.household_id AND r.polygon_hash=i.room_hash
		WHERE p.owner_id=$1 AND p.household_id=$2 AND `+runnableProfile+` AND u.access_revision::text=$3 AND h.time_zone=$4
		AND p.tools->'dotRoutines'->$5::int=$6::jsonb AND i.id=$7 AND i.type_key=$8
		AND coalesce(i.status,'normal')='normal' AND (CASE WHEN $10::boolean THEN (p.tools @> '{"physical":true,"control":true}'::jsonb AND `+dotBoundLamp+`) ELSE t.driver='simulator' AND NOT (i.attrs?'binding') END)
		AND `+routineStamp+`=$9)`, actor, j.home, j.access, j.zone, j.index, j.task, item, target.Type, target.Stamp, physical).Scan(&valid)
	if err != nil || !valid {
		return agentDenied()
	}
	return nil
}

// Compare and swap one occurrence. No connection or database lock is held
// across device I/O. Abandoned claims are never automatically replayed.
func (s *Server) storeOccurrence(ctx context.Context, j *routineJob, next dotRoutine) (bool, error) {
	return swapOccurrence(ctx, s.db(), j, next)
}

type occurrenceWriter interface {
	Exec(context.Context, string, ...any) (pgconn.CommandTag, error)
}

func swapOccurrence(ctx context.Context, db occurrenceWriter, j *routineJob, next dotRoutine) (bool, error) {
	tag, err := db.Exec(ctx, `UPDATE agent_profile p SET tools=jsonb_set(p.tools,ARRAY['dotRoutines',$3::int::text],$4::jsonb,false)
		FROM app_user u,household h WHERE p.owner_id=$1 AND p.household_id=$2 AND h.id=p.household_id
		AND `+runnableProfile+` AND u.access_revision::text=$5 AND h.time_zone=$6
		AND p.tools->'dotRoutines'->$3::int=$7::jsonb`, j.user, j.home, j.index, next, j.access, j.zone, j.task)
	if err != nil || tag.RowsAffected() != 1 {
		return false, err
	}
	j.task = next
	return true, nil
}

func (j routineJob) due(now time.Time) (dotRoutine, []int, bool) {
	r := j.task
	day, slot := now.Format(time.DateOnly), now.Hour()*60+now.Minute()
	if r.Paused || len(r.Actions) == 0 || len(r.Actions) != len(r.Targets) || r.Start > day || r.Access != j.access || r.Zone != j.zone {
		return r, nil, false
	}
	if r.Repeat == "once" && day > r.Date {
		if r.LastDate != r.Date {
			r.Block, r.Recovered = nil, nil
			r.LastDate, r.LastSlot, r.Status, r.Completed = r.Date, -1, "missed", 0
			return r, nil, true
		}
		// An ok minute can leave later steps pending. Keep the confirmed
		// count and record the first missed minute, as for a same-day miss.
		// A running claim may still be finishing on another worker.
		if r.Status != "ok" || r.Completed <= 0 || r.Completed >= len(r.Actions) {
			return r, nil, false
		}
		next := r.Actions[r.Completed]
		if next.Minute == nil || next.On == nil || *next.Minute <= r.LastSlot {
			return r, nil, false
		}
		r.LastSlot, r.Status = *next.Minute, "missed"
		return r, nil, true
	}
	if !r.includes(now) {
		return r, nil, false
	}
	if day != r.LastDate {
		r.Block, r.Recovered = nil, nil
		r.Completed, r.LastSlot, r.Status = 0, -1, ""
	} else if r.LastSlot >= slot || r.Status != "ok" {
		return r, nil, false
	}
	var steps []int
	for index, act := range r.Actions {
		if act.Minute == nil || act.On == nil {
			return r, nil, false
		}
		if *act.Minute <= r.LastSlot || *act.Minute > slot {
			continue
		}
		if *act.Minute < slot {
			// Never start the middle of a sequence after sleep or a blue interval.
			r.LastDate, r.LastSlot, r.Status = day, *act.Minute, "missed"
			return r, nil, true
		}
		steps = append(steps, index)
	}
	if len(steps) == 0 {
		return r, nil, false
	}
	r.LastDate, r.LastSlot, r.Status = day, slot, "running"
	return r, steps, true
}

func (s *Server) RunDotSchedules(ctx context.Context) error {
	s.dotRunMu.Lock()
	defer s.dotRunMu.Unlock()
	return s.runDotSchedules(ctx)
}

func (s *Server) runDotSchedules(ctx context.Context) error {
	if !agentEnabled() || s.options.Channel != "latest" || s.commands == nil || s.db() == nil {
		return nil
	}
	active, stamp, err := s.deploymentPeriod(ctx)
	if err != nil || !active {
		return err
	}
	if original, ok := ctx.Value(activationKey{}).(int64); ok && original != stamp {
		return agentDenied()
	}
	ctx = context.WithValue(ctx, activationKey{}, stamp)
	rows, err := s.db().Query(ctx, `SELECT p.owner_id,p.household_id,u.access_revision::text,h.time_zone,p.tools->'dotRoutines'
		FROM agent_profile p JOIN app_user u ON u.id=p.owner_id JOIN household h ON h.id=p.household_id
		WHERE p.tools?'dotRoutines' AND `+runnableProfile+` ORDER BY p.owner_id`)
	if err != nil {
		return err
	}
	defer rows.Close()
	var jobs []routineJob
	for rows.Next() {
		var owner scheduledOwner
		var list []dotRoutine
		if err := rows.Scan(&owner.user, &owner.home, &owner.access, &owner.zone, &list); err != nil {
			return err
		}
		if !s.options.Demo && owner.home == store.DefaultHouseholdID {
			continue
		}
		for n, r := range list {
			jobs = append(jobs, routineJob{owner, r, n})
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	var result error
	for _, j := range jobs {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		loc, err := time.LoadLocation(j.zone)
		if err != nil {
			continue
		}
		next, steps, due := j.due(time.Now().In(loc))
		if !due {
			continue
		}
		if !s.Active(ctx) {
			break
		}
		ok, err := s.storeOccurrence(ctx, &j, next)
		if err != nil {
			result = err
			continue
		}
		if !ok || len(steps) == 0 {
			continue
		}
		next.Status = "ok"
		for _, index := range steps {
			d := &dotDispatch{job: j, step: index}
			if err := s.runRoutineStep(ctx, d); err != nil {
				next.Status = "blocked"
				next.Block = rejectionCause(err, next, time.Now().In(loc))
				break
			}
			next.Completed++
		}
		if _, err := s.storeOccurrence(ctx, &j, next); err != nil {
			result = err
		}
	}
	return result
}

func (s *Server) runRoutineStep(ctx context.Context, d *dotDispatch) error {
	j := d.job
	item := j.task.Actions[d.step].Item
	key, want := d.command()
	ctx = context.WithValue(store.WithHousehold(ctx, j.home), dotDispatchKey{}, d)
	if err := s.Authorize(ctx, j.user, item, key, want); err != nil {
		return err
	}
	var updated *time.Time
	var same, reported bool
	err := s.db().QueryRow(ctx, `SELECT updated_at,value=$3::jsonb,source<>'timeout' AND jsonb_typeof(value)=jsonb_typeof($3::jsonb) FROM capability_state
		WHERE item_id=$1 AND capability_key=$2`, item, key, want).Scan(&updated, &same, &reported)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	physical := j.task.Targets[d.step].Type == "mijia_desk_lamp"
	if updated != nil && !reported || physical && updated == nil {
		return errRoutineReading
	}
	if same && !physical {
		return nil
	}
	_, err = s.dispatchChecked(ctx, control.Command{CreatedBy: j.user, Source: "automation", SimulatorOnly: !physical,
		RequestID: uuid.New(), ItemID: item, CapabilityKey: key, Value: want, ExpectedUpdatedAt: updated, ExpectUnreported: updated == nil,
		BeforeDispatch: func(c context.Context) error { return s.Authorize(c, j.user, item, key, want) }})
	return err
}
