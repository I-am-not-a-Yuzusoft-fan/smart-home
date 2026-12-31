package api

import (
	"encoding/json"
	"fmt"
	"time"

	"github.com/google/uuid"
)

type agentHabit struct {
	Minute int       `json:"minute"`
	Days   int       `json:"days"`
	Last   time.Time `json:"last"`
	Text   string    `json:"text"`
	Target *bool     `json:"target"`
}

// Count distinct household-local dates, never raw clicks. Half-hour bins
// make the evidence explainable. Only the strongest pattern per item is offered.
func (a *agentRequest) attachHabits(items []agentItem) error {
	var ids []uuid.UUID
	for _, i := range items {
		if !i.Memo.Muted && i.Kind == "device" {
			ids = append(ids, i.ID)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	rows, err := a.tx.Query(a.ctx, `SELECT c.item_id, capability_key, target, created_at
        FROM command_log c LEFT JOIN agent_memo m
          ON m.household_id=c.household_id AND m.owner_id=c.created_by AND m.item_id=c.item_id
        WHERE c.household_id=$1 AND created_by=$2 AND source='manual' AND status='ok'
          AND c.item_id=ANY($3::uuid[]) AND created_at>=GREATEST($4::timestamptz, m.learn_after, now()-interval '30 days')
          AND created_at<=now()
          AND capability_key IN ('on','brightness','target_temp','position','volume','color_temp')
        ORDER BY created_at DESC,id DESC LIMIT 2000`, a.home, a.user, ids, *a.learnFrom)
	if err != nil {
		return err
	}
	defer rows.Close()
	type key struct {
		id     uuid.UUID
		minute int
		text   string
	}
	type observation struct {
		habit agentHabit
		dates map[string]bool
	}
	groups := make(map[key]*observation)
	for rows.Next() {
		var id uuid.UUID
		var capability string
		var target json.RawMessage
		var at time.Time
		if err := rows.Scan(&id, &capability, &target, &at); err != nil {
			return err
		}
		label, b := habitLabel(capability, target)
		if label == "" {
			continue
		}
		local := at.In(a.now.Location())
		k := key{id, local.Hour()*60 + local.Minute()/30*30, label}
		sample := groups[k]
		if sample == nil {
			sample = &observation{agentHabit{Minute: k.minute, Last: at, Text: label, Target: b}, make(map[string]bool)}
			groups[k] = sample
		}
		sample.dates[local.Format(time.DateOnly)] = true
	}
	if err := rows.Err(); err != nil {
		return err
	}
	best := make(map[uuid.UUID]*agentHabit)
	at := a.now.Hour()*60 + a.now.Minute()
	current := func(h *agentHabit) bool { return a.tools.Dot && h.Target != nil && at >= h.Minute && at < h.Minute+30 }
	for k, g := range groups {
		g.habit.Days = len(g.dates)
		if g.habit.Days < 3 {
			continue
		}
		prev := best[k.id]
		if prev != nil && current(prev) != current(&g.habit) {
			if current(&g.habit) {
				best[k.id] = &g.habit
			}
			continue
		}
		if prev == nil || g.habit.Days > prev.Days || g.habit.Days == prev.Days &&
			(g.habit.Last.After(prev.Last) || g.habit.Last.Equal(prev.Last) && g.habit.Text < prev.Text) {
			best[k.id] = &g.habit
		}
	}
	for j := range items {
		items[j].Habit = best[items[j].ID]
	}
	return nil
}

func habitLabel(capability string, target json.RawMessage) (string, *bool) {
	var value any
	if json.Unmarshal(target, &value) != nil {
		return "", nil
	}
	if capability == "on" {
		if on, ok := value.(bool); ok {
			if on {
				return "打开", &on
			}
			return "关闭", &on
		}
		return "", nil
	}
	if n, ok := value.(float64); ok {
		switch capability {
		case "brightness":
			return fmt.Sprintf("亮度设为 %g%%", n), nil
		case "position":
			return fmt.Sprintf("开合度设为 %g%%", n), nil
		case "target_temp":
			return fmt.Sprintf("目标温度设为 %g ℃", n), nil
		case "color_temp":
			return fmt.Sprintf("色温设为 %g K", n), nil
		case "volume":
			return fmt.Sprintf("音量设为 %g%%", n), nil
		}
	}
	return "", nil
}
