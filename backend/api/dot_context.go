package api

import "github.com/google/uuid"

type routineRevision struct {
	Token uuid.UUID    `json:"token"`
	Draft routineInput `json:"draft"`
}

func (j *inferenceJob) revisingRoutine() bool {
	return j.in.EditingRoutineID != nil || j.priorPreview != nil
}

// A typed revision consumes the exact preview visible in this session. A
// user-written prefix cannot put the model in revision mode. Consuming the
// old ticket only invalidates it, never publishes a routine. A replacement
// still requires its own preview and approval after inference.
func (j *inferenceJob) takePreview(a *agentRequest) error {
	p := j.in.EditingPreview
	if p == nil || p.Token == uuid.Nil || !j.conversational() || !j.canEditRoutine() || j.in.ContextRoutineID != nil {
		return agentDenied()
	}
	if j.in.EditingRoutineID != nil {
		if _, err := j.editingRoutine(); err != nil {
			return err
		}
	}
	prior, err := a.prepareRoutine(p.Draft)
	if err != nil {
		return err
	}
	if id := j.in.EditingRoutineID; id != nil {
		prior.ID = *id
	}
	if _, err = a.approve("dot-routine", prior, p.Token); err != nil {
		return err
	}
	j.priorPreview = &prior
	j.in.EditingPreview = nil
	return nil
}

func (j *inferenceJob) canEditRoutine() bool {
	t := j.data.Tools
	return j.in.Mode == "dot" && j.in.Inventory && j.account.Role == "admin" && !j.account.Panel && !j.account.Policy.Restricted && t.Enabled && t.Inventory && t.Dot
}

// Resolve a single revision inside the current owner's private dashboard.
// Forward only the timing, switch values and per-request ordinals. Never
// serialize dotRoutine itself (access stamps, IDs, title, execution state).
func (j *inferenceJob) editingRoutine() (any, error) {
	if !j.canEditRoutine() {
		return nil, agentDenied()
	}
	if j.priorPreview != nil {
		return j.projectRoutine(*j.priorPreview)
	}
	if j.in.EditingRoutineID == nil || *j.in.EditingRoutineID == uuid.Nil {
		return nil, agentDenied()
	}
	for _, r := range j.data.Routines {
		if r.ID == *j.in.EditingRoutineID {
			return j.projectRoutine(r)
		}
	}
	return nil, agentStale()
}

func (j *inferenceJob) projectRoutine(r dotRoutine) (any, error) {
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

// A topic anchor is weaker than editingRoutine. It is never an edit target,
// an approval, or evidence of an outcome. Resolve only the owner's visible
// equipment. Omit the entire anchor if a participant is no longer available.
func (j *inferenceJob) threadTargets() []int {
	if j.in.ContextRoutineID == nil || *j.in.ContextRoutineID == uuid.Nil || !j.in.Dialogue || !j.canEditRoutine() || !j.data.Tools.Schedule || j.revisingRoutine() {
		return nil
	}
	for _, r := range j.data.Routines {
		if r.ID != *j.in.ContextRoutineID || r.Access != j.account.AccessRevision || r.Zone != j.account.TimeZone || len(r.Actions) == 0 || len(r.Actions) > 12 {
			continue
		}
		indices := make(map[uuid.UUID]int, len(j.data.Items))
		for n, v := range j.data.Items {
			if v.Kind == "device" {
				indices[v.ID] = n + 1
			}
		}
		targets := []int{}
		for _, a := range r.Actions {
			index, ok := indices[a.Item]
			if !ok {
				return nil
			}
			if index != 0 {
				targets = append(targets, index)
				indices[a.Item] = 0
			}
		}
		return targets
	}
	return nil
}
