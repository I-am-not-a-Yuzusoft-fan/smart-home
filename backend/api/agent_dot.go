package api

import (
	"context"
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

type dotIntent struct {
	Item              uuid.UUID
	Title, Room, Type string
	Target, Physical  bool
	Reading, Edited   time.Time
}

// A prompt can only propose a single power switch. Every confirmation resolves
// the item again, in the same home, without ever returning binding attributes.
func (a *agentRequest) dotSwitch() (any, error) {
	if !a.tools.Enabled || !a.tools.Dot || !a.tools.Control || !a.tools.Inventory {
		return nil, agentDenied()
	}
	var in struct {
		Item  uuid.UUID  `json:"itemId"`
		On    *bool      `json:"on"`
		Token *uuid.UUID `json:"token"`
	}
	if err := a.decode(&in); err != nil {
		return nil, err
	}
	if in.On == nil {
		return nil, agentInvalid("需要明确的开关目标。")
	}
	i, err := a.item(in.Item)
	if err != nil {
		return nil, err
	}
	if i.Status != "normal" || !store.CanControlItem(a.ctx, i.ID, "on", *in.On) {
		return nil, agentDenied()
	}
	if i.On == nil || i.Updated == nil || *i.On == *in.On {
		return nil, agentInvalid("状态未知或设备已处于目标状态，请重新核对。")
	}
	intent := dotIntent{Item: i.ID, Title: i.Name, Room: i.Room, Type: i.TypeKey, Target: *in.On, Reading: *i.Updated}
	var virtual, bound bool
	err = a.tx.QueryRow(a.ctx, `SELECT i.updated_at,coalesce(t.driver='simulator' AND NOT (i.attrs?'binding'),false),
 coalesce(t.driver='mijia-lan' AND i.attrs#>>'{binding,householdId}'=i.household_id::text AND physical_target_key(i.type_key,i.attrs) IS NOT NULL,false)
 FROM item i JOIN item_type t ON i.type_key=t.key WHERE i.id=$1 AND i.household_id=$2 FOR SHARE OF i`, i.ID, a.home).Scan(&intent.Edited, &virtual, &bound)
	if err != nil {
		return nil, err
	}
	switch i.TypeKey {
	case "mijia_desk_lamp":
		if !a.cloud || !a.tools.Physical || !bound {
			return nil, agentDenied()
		}
		intent.Physical = true
	case "lamp", "desk_lamp", "ceiling_light", "light_strip", "fan", "purifier":
		if !virtual {
			return nil, agentDenied()
		}
	default:
		return nil, agentDenied()
	}
	var token uuid.UUID
	if in.Token != nil {
		token = *in.Token
		if token == uuid.Nil {
			return nil, agentStale()
		}
	}
	ticket, err := a.approve("dot-switch", intent, token)
	if err != nil {
		return nil, err
	}
	if in.Token == nil {
		return map[string]any{"token": ticket.Token, "expires": ticket.Expires, "item": i, "physical": intent.Physical, "on": intent.Target}, nil
	}
	a.dotAction = &intent
	a.command = &control.Command{ExpectedUpdatedAt: i.Updated, SimulatorOnly: !intent.Physical, RequestID: token, ItemID: i.ID, CapabilityKey: "on", Value: intent.Target, Source: "automation", CreatedBy: a.user, UserConfirmedAI: true}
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
