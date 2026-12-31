package api

import (
	"testing"
	"time"
)

func onceBeforeMidnight() (routineJob, time.Time) {
	first, last := 23*60+50, 23*60+59
	on, off := true, false
	j := routineJob{
		scheduledOwner: scheduledOwner{zone: "Asia/Shanghai"},
		task: dotRoutine{
			routineInput: routineInput{
				Repeat: "once", Date: "2026-12-31",
				Actions: []routineAction{{Minute: &first, On: &on}, {Minute: &last, On: &off}},
			},
			Zone: "Asia/Shanghai", Start: "2026-12-31", Targets: make([]routineTarget, 2),
			LastDate: "2026-12-31", LastSlot: first, Status: "ok", Completed: 1,
		},
	}
	midnight := time.Date(2027, 1, 1, 0, 0, 0, 0, time.FixedZone("Asia/Shanghai", 8*60*60))
	return j, midnight
}

func TestDotClockOnceMissedAfterMidnight(t *testing.T) {
	j, midnight := onceBeforeMidnight()
	next, steps, changed := j.due(midnight)
	if !changed || len(steps) != 0 || next.Status != "missed" || next.Completed != 1 ||
		next.LastDate != "2026-12-31" || next.LastSlot != 1439 {
		t.Fatalf("want 1/2, missed Dec 31 23:59 without dispatch, got %+v steps=%v changed=%t", next, steps, changed)
	}
	j.task = next
	for _, again := range []time.Time{midnight, midnight.Add(23*time.Hour + 59*time.Minute), midnight.AddDate(0, 0, 5)} {
		if _, steps, changed := j.due(again); changed || len(steps) != 0 {
			t.Fatalf("missed occurrence reopened at %v: steps=%v changed=%t", again, steps, changed)
		}
	}
}

func TestDotClockOnceClaimAcrossMidnight(t *testing.T) {
	j, midnight := onceBeforeMidnight()
	claim, steps, changed := j.due(midnight.Add(-time.Minute))
	if !changed || claim.Status != "running" || len(steps) != 1 || steps[0] != 1 {
		t.Fatalf("expected only the second step at 23:59, got %+v steps=%v", claim, steps)
	}
	// Another worker may see a pending claim before its result is saved.
	for _, outcome := range []struct {
		status    string
		completed int
	}{{"running", 1}, {"ok", 2}, {"blocked", 1}} {
		j.task = claim
		j.task.Status, j.task.Completed = outcome.status, outcome.completed
		if _, steps, changed := j.due(midnight); changed || len(steps) != 0 {
			t.Fatalf("overwrote or replayed %s at midnight: steps=%v changed=%t", outcome.status, steps, changed)
		}
	}
}

func TestDotClockOnceExpiredWithoutStarting(t *testing.T) {
	j, midnight := onceBeforeMidnight()
	j.task.LastDate, j.task.LastSlot, j.task.Status, j.task.Completed = "", -1, "", 0
	next, steps, changed := j.due(midnight.AddDate(0, 0, 2))
	if !changed || len(steps) != 0 || next.Status != "missed" || next.Completed != 0 ||
		next.LastDate != "2026-12-31" || next.LastSlot != -1 {
		t.Fatalf("expired unstarted routine: %+v steps=%v changed=%t", next, steps, changed)
	}
}
