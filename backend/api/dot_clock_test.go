package api

import (
	"testing"
	"time"
)

func TestDotClockSequence(t *testing.T) {
	zone, _ := time.LoadLocation("Asia/Shanghai")
	at := func(d, h, m int) time.Time { return time.Date(2026, 12, d, h, m, 0, 0, zone) }
	first, second, on := 1015, 1020, true
	j := routineJob{scheduledOwner: scheduledOwner{zone: zone.String()}, task: dotRoutine{
		Zone: zone.String(), Start: "2026-12-01", routineInput: routineInput{Repeat: "weekdays",
			Actions: []routineAction{{Minute: &first, On: &on}, {Minute: &second, On: &on}, {Minute: &second, On: &on}}},
		Targets: make([]routineTarget, 3),
	}}
	for _, dt := range []time.Time{at(5, 16, 55), at(7, 16, 54)} {
		if _, _, ok := j.due(dt); ok {
			t.Fatal("weekend or premature dispatch")
		}
	}
	missed, slots, _ := j.due(at(7, 17, 0))
	if len(slots) > 0 || missed.Status != "missed" {
		t.Fatal("missed first slot cannot start the next step")
	}
	one, slots, ok := j.due(at(7, 16, 55))
	if !ok || len(slots) != 1 || slots[0] != 0 {
		t.Fatal("first step missing")
	}
	j.task = one
	if _, _, ok = j.due(at(7, 16, 55)); ok {
		t.Fatal("would replay first step")
	}
	if _, _, ok = j.due(at(7, 17, 0)); ok {
		t.Fatal("unknown first outcome cannot start second step")
	}
	j.task.Status = "ok"
	_, slots, ok = j.due(at(7, 17, 0))
	if !ok || len(slots) != 2 || slots[0] != 1 || slots[1] != 2 {
		t.Fatal("ordered same-minute steps missing")
	}
	j.task.Paused = true
	if _, _, ok = j.due(at(8, 16, 55)); ok {
		t.Fatal("paused task should stay stopped")
	}
}
