package api

import (
	"context"
	"encoding/json"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

// A bounded, private journal in the owner's existing profile. Entries are inert
// text. A due entry never carries authority to execute a command.
type dotEntry struct {
	ID        uuid.UUID `json:"id"`
	Text      string    `json:"text"`
	Minute    *int      `json:"minute"`
	Date      string    `json:"date,omitempty"` // empty + minute means daily in the home's zone
	Completed string    `json:"completed,omitempty"`
	Due       bool      `json:"due,omitempty"`
}

func (a *agentRequest) dotEntries() []dotEntry {
	if !a.tools.Enabled || !a.tools.Dot || !a.tools.Memory {
		return nil
	}
	var out []dotEntry
	today := a.now.Format(time.DateOnly)
	for _, e := range a.entries {
		if e.Minute != nil {
			if !a.tools.Reminders {
				continue
			}
			// One-shot reminders remain visible after a missed notification. A daily
			// occurrence expires at the next local midnight.
			e.Due = e.Completed == "" && e.Date != "" && e.Date < today ||
				(e.Date == "" || e.Date == today) && e.Completed != today && a.now.Hour()*60+a.now.Minute() >= *e.Minute
		}
		out = append(out, e)
	}
	return out
}

func (a *agentRequest) dotEdit() (any, error) {
	if !a.tools.Enabled || !a.tools.Dot || !a.tools.Memory {
		return nil, agentDenied()
	}
	var in struct {
		Op     string    `json:"op"`
		ID     uuid.UUID `json:"id"`
		Text   string    `json:"text"`
		Minute *int      `json:"minute"`
		Date   string    `json:"date"`
	}
	if err := a.decode(&in); err != nil {
		return nil, err
	}
	switch in.Op {
	case "add":
		text := strings.TrimSpace(in.Text)
		if text == "" || utf8.RuneCountInString(text) > 160 || strings.IndexFunc(text, unicode.IsControl) >= 0 || len(a.entries) >= 64 || in.ID != uuid.Nil {
			return nil, agentInvalid("最多保存 64 条记录，每条需为 1 至 160 字的单行文本。")
		}
		if in.Minute != nil {
			if !a.tools.Reminders {
				return nil, agentDenied()
			}
			if *in.Minute < 0 || *in.Minute >= 1440 {
				return nil, agentInvalid("提醒时间无效。")
			}
		}
		if in.Date != "" {
			d, err := time.ParseInLocation(time.DateOnly, in.Date, a.now.Location())
			if err != nil || in.Minute == nil || in.Date < a.now.Format(time.DateOnly) || d.After(a.now.AddDate(1, 0, 0)) || (in.Date == a.now.Format(time.DateOnly) && *in.Minute < a.now.Hour()*60+a.now.Minute()) {
				return nil, agentInvalid("请指定未来一年内尚未过去的提醒时间。")
			}
		}
		for _, old := range a.entries {
			if old.Text == text && old.Date == in.Date && (old.Minute == nil && in.Minute == nil || old.Minute != nil && in.Minute != nil && *old.Minute == *in.Minute) {
				return nil, agentInvalid("已经有相同记录，请勿重复添加。")
			}
		}
		a.entries = append(a.entries, dotEntry{ID: uuid.New(), Text: text, Minute: in.Minute, Date: in.Date})
	case "done", "remove":
		for n, e := range a.entries {
			if e.ID != in.ID {
				continue
			}
			if e.Minute != nil && !a.tools.Reminders {
				return nil, agentDenied()
			}
			if in.Op == "remove" {
				a.entries = append(a.entries[:n], a.entries[n+1:]...)
			} else {
				due := false
				for _, v := range a.dotEntries() {
					if v.ID == e.ID {
						due = v.Due
					}
				}
				if !due {
					return nil, agentStale()
				}
				a.entries[n].Completed = a.now.Format(time.DateOnly)
			}
			return a.save()
		}
		return nil, agentMissing()
	default:
		return nil, agentInvalid("未知的记录操作。")
	}
	return a.save()
}

// Project only supported controls for a particular device, independent of
// any model-provided capability names. Recheck actor and binding on dispatch.
func dotCapabilities(i agentItem, virtual, physical bool) []control.CapabilitySpec {
	if i.Status != "normal" || i.Kind != "device" || watchAppliance(i) {
		return nil
	}
	if i.TypeKey == "mijia_desk_lamp" {
		if !physical {
			return nil
		}
	} else if !virtual || !(routineType(i.TypeKey) || i.TypeKey == "ac" || i.TypeKey == "smart_tv") {
		return nil
	}
	out := i.controls[:0]
	for _, c := range i.controls {
		if !c.Writable || i.TypeKey == "mijia_desk_lamp" && c.Key != "on" {
			continue
		}
		switch c.Key {
		case "on", "brightness", "color_temp", "position", "volume", "level", "speed", "mode", "fan_speed", "target_temp":
			out = append(out, c)
		}
	}
	return out
}

type deviceSetting struct {
	On         *bool  `json:"on,omitempty"`
	Capability string `json:"capability,omitempty"`
	Value      any    `json:"value,omitempty"`
}

func (req deviceSetting) resolve(i agentItem) (control.CapabilitySpec, any, error) {
	key, value := req.Capability, req.Value
	if req.On != nil && key == "" && value == nil {
		key, value = "on", *req.On
	} else if req.On != nil || key == "" || key == "on" || value == nil {
		return control.CapabilitySpec{}, nil, agentInvalid("请只指定一项设备操作。")
	}
	if len(i.controls) == 0 {
		return control.CapabilitySpec{}, nil, agentDenied()
	}
	for _, c := range i.controls {
		if c.Key == key && c.Accepts(value) {
			return c, value, nil
		}
	}
	return control.CapabilitySpec{}, nil, agentInvalid("设备不支持这项设置或数值超出范围。")
}

type dotIntent struct {
	Item              uuid.UUID
	Title, Room, Type string
	Capability        control.CapabilitySpec
	Before, Target    any
	Physical          bool
	Reading           *time.Time
	Edited            time.Time
}

func (a *agentRequest) dotSwitch() (any, error) {
	if !a.tools.Enabled || !a.tools.Dot || !a.tools.Control || !a.tools.Inventory {
		return nil, agentDenied()
	}
	var in struct {
		Item uuid.UUID `json:"itemId"`
		deviceSetting
		Token *uuid.UUID `json:"token"`
		Retry *retryRef  `json:"retry"`
	}
	if err := a.decode(&in); err != nil {
		return nil, err
	}
	i, err := a.item(in.Item)
	if err != nil {
		return nil, err
	}
	spec, value, err := in.resolve(i)
	if err != nil {
		return nil, err
	}
	if !store.CanControlItem(a.ctx, i.ID, spec.Key, value) {
		return nil, agentDenied()
	}
	var retry *confirmedRetry
	if in.Retry != nil {
		retry, err = a.verifyRetry(in.Retry, i, spec.Key, value)
		if err != nil {
			return nil, err
		}
	}
	intent := dotIntent{Item: i.ID, Title: i.Name, Room: i.Room, Type: i.TypeKey, Capability: spec, Target: value, Physical: i.TypeKey == "mijia_desk_lamp"}
	var raw []byte
	err = a.tx.QueryRow(a.ctx, `SELECT i.updated_at,cs.updated_at,CASE WHEN cs.source<>'timeout' THEN cs.value END
 FROM item i LEFT JOIN capability_state cs ON cs.item_id=i.id AND cs.capability_key=$3
 WHERE i.id=$1 AND i.household_id=$2 AND i.type_key=$4 FOR SHARE OF i`, i.ID, a.home, spec.Key, i.TypeKey).Scan(&intent.Edited, &intent.Reading, &raw)
	if err != nil {
		return nil, err
	}
	// Only a new simulated device may have no reading. An invalid or timed-out
	// reading must never be mistaken for a fresh device.
	if intent.Reading == nil {
		if intent.Physical {
			return nil, agentInvalid("请先同步真机状态，再确认控制。")
		}
	} else {
		if json.Unmarshal(raw, &intent.Before) != nil || !spec.Accepts(intent.Before) {
			return nil, agentInvalid("设备读数无效或已超时，请重新同步。")
		}
		if intent.Before == value {
			return nil, agentInvalid("设备已处于目标状态，无需重复执行。")
		}
	}
	var token uuid.UUID
	if in.Token != nil {
		token = *in.Token
		if token == uuid.Nil {
			return nil, agentStale()
		}
	}
	kind := "dot-switch"
	var approval any = intent
	if retry != nil {
		kind = "dot-retry"
		approval = []any{intent, in.Retry, retry.dispatch.job.task}
	}
	ticket, err := a.approve(kind, approval, token)
	if err != nil {
		return nil, err
	}
	if in.Token == nil {
		preview := map[string]any{"token": ticket.Token, "item": i, "physical": intent.Physical, "before": intent.Before, "name": spec.Name, "unit": spec.Unit, "options": spec.Options}
		if in.On != nil {
			preview["on"] = *in.On
		} else {
			preview["capability"], preview["value"] = spec.Key, in.Value
		}
		if retry != nil {
			preview["retry"] = in.Retry
			if retry.before.Before(ticket.Expires) {
				ticket.Expires = retry.before
			}
			preview["validForMs"] = max(0, time.Until(ticket.Expires).Milliseconds())
		}
		preview["expires"] = ticket.Expires
		return preview, nil
	}
	if retry != nil {
		if err := a.claimRetry(retry); err != nil {
			return nil, err
		}
	}
	a.dotAction = &intent
	a.command = &control.Command{ExpectedUpdatedAt: intent.Reading, ExpectUnreported: intent.Reading == nil, SimulatorOnly: !intent.Physical, RequestID: token, ItemID: i.ID, CapabilityKey: spec.Key, Value: intent.Target, Source: "automation", CreatedBy: a.user, UserConfirmedAI: true}
	if retry != nil {
		a.command.ExpectedManualAt = &retry.manualAt
	}
	return map[string]string{"status": "ok"}, nil
}

func (a *agentRequest) checkDotDispatch(ctx context.Context, pool *pgxpool.Pool) error {
	var valid bool
	d := a.dotAction
	err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM agent_profile p JOIN item i ON p.household_id=i.household_id
 JOIN app_user u ON u.id=p.owner_id AND u.household_id=p.household_id
 WHERE p.owner_id=$1 AND p.household_id=$2 AND p.revision=$3 AND p.tools @> '{"enabled":true,"dot":true,"inventory":true,"control":true}'::jsonb
 AND (NOT $4 OR p.tools @> '{"physical":true}'::jsonb) AND i.id=$5 AND i.updated_at=$6 AND i.type_key=$7 AND u.access_revision::text=$8)`,
		a.user, a.home, a.revision, d.Physical, d.Item, d.Edited, d.Type, a.account.AccessRevision).Scan(&valid)
	if err != nil || !valid {
		return agentDenied()
	}
	return nil
}
