package api

import (
	"regexp"
	"strings"

	"github.com/google/uuid"
)

// A proposed plan must account for each explicit action exactly once.
// Only compare facts from the CURRENT request against the visible inventory.
// This check cannot create a draft, resolve an unknown nickname, or authorize
// a device. The editor also checks aliases, partial instructions and revisions.
type namedStep struct {
	id     uuid.UUID
	on     bool
	minute int // -1 when the time is bound separately (e.g. "ten minutes from now")
}

var stepBreak = regexp.MustCompile(`[,;。!]|随后|然后|接着|同时|并且?|再`)
var listedVerb = regexp.MustCompile(`(?:和|以及|、)((?:把|将)?` + clockVerb + `)`)
var listedName = regexp.MustCompile(`以及|和|跟|、`)

func (j *inferenceJob) namedStepsMatch(actions []routineAction, reference *clockReference) bool {
	text := clockText(j.in.Prompt)
	if j.revisingRoutine() || containsAny(text, "所有", "全部", "全屋", "全家", "场景", "回家", "离家", "出门", "整套", "提前", "推迟", "左右", "到家") {
		return true
	}
	names := map[string]uuid.UUID{}
	for _, item := range j.data.Items {
		if item.Kind != "device" || item.Name == "" {
			continue
		}
		for _, label := range []string{item.Name, item.Room + item.Name, item.Room + "的" + item.Name} {
			key := controlText(label)
			if old, ok := names[key]; ok && old != item.ID {
				names[key] = uuid.Nil
			} else {
				names[key] = item.ID
			}
		}
	}
	text = clockTail.ReplaceAllString(repeatReference.ReplaceAllString(dayReference.ReplaceAllString(text, ""), ""), "")
	text = listedVerb.ReplaceAllString(text, ",$1")
	var required []namedStep
	period, minute := "", -1
	for _, clause := range stepBreak.Split(text, -1) {
		clocks := timeReference.FindAllStringSubmatch(clause, 2)
		if len(clocks) > 1 {
			return true
		}
		if len(clocks) > 0 {
			mark := clocks[0]
			period = clockPeriod(mark, period)
			h, m, _, reason := clockReading(mark, period)
			if reason != "" {
				return false
			}
			minute = 60*h + m
			if reference != nil {
				// The whole request has just one verified clock. Use its
				// household interpretation here too, including a spoken PM.
				minute = reference.Minute
			}
		}
		direction := clockActionText(clause)
		for _, token := range []*regexp.Regexp{delayReference, timeReference, clockHourFragment, clockLead, clockTail} {
			clause = token.ReplaceAllString(clause, "")
		}
		if clause == "" {
			continue
		}
		if direction == "" {
			return true
		}
		// Strip only the verb. A label can itself contain 开 or 关.
		if v := clockVerbStart.FindString(clause); v != "" {
			clause = strings.TrimPrefix(clause, v)
		} else {
			clause = clockVerbEnd.ReplaceAllString(clause, "")
		}
		labels := []string{clause}
		if _, known := names[clause]; !known {
			labels = listedName.Split(clause, -1)
		}
		for _, label := range labels {
			id, known := names[label]
			if !known {
				return true
			}
			if id == uuid.Nil {
				return false
			}
			required = append(required, namedStep{id, direction == "打开", minute})
		}
	}
	if len(required) == 0 {
		return true
	}
	if len(required) != len(actions) {
		return false
	}
	// Do not zip by index. Equal-time steps can be presented in any order.
	used := make([]bool, len(actions))
	for _, step := range required {
		matched := false
		for i, a := range actions {
			if !used[i] && step.id == a.Item && step.on == *a.On && (step.minute < 0 || step.minute == *a.Minute) {
				used[i], matched = true, true
				break
			}
		}
		if !matched {
			return false
		}
	}
	return true
}
