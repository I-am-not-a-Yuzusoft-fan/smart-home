package api

import "github.com/google/uuid"

func (j *inferenceJob) canEditRoutine() bool {
	t := j.data.Tools
	return j.in.Mode == "dot" && j.in.Inventory && j.account.Role == "admin" && !j.account.Panel && !j.account.Policy.Restricted && t.Enabled && t.Inventory && t.Dot
}

// Resolve a single revision inside the current owner's private dashboard.
// Forward only the timing, switch values and per-request ordinals. Never
// serialize dotRoutine itself (access stamps, IDs, title, execution state).
func (j *inferenceJob) editingRoutine() (any, error) {
	if !j.canEditRoutine() || j.in.EditingRoutineID == nil || *j.in.EditingRoutineID == uuid.Nil {
		return nil, agentDenied()
	}
	for _, r := range j.data.Routines {
		if r.ID != *j.in.EditingRoutineID {
			continue
		}
		if len(r.Actions) == 0 || len(r.Actions) > 12 {
			return nil, agentStale()
		}
		indices := make(map[uuid.UUID]int, len(j.data.Items))
		for k, v := range j.data.Items {
			if v.Schedulable {
				indices[v.ID] = k + 1
			}
		}
		steps := make([]map[string]any, 0, len(r.Actions))
		for _, a := range r.Actions {
			idx := indices[a.Item]
			if idx == 0 || a.On == nil || a.Minute == nil {
				return nil, agentStale()
			}
			steps = append(steps, map[string]any{"index": idx, "minute": *a.Minute, "on": *a.On})
		}
		return map[string]any{"repeat": r.Repeat, "date": r.Date, "actions": steps}, nil
	}
	return nil, agentStale()
}
