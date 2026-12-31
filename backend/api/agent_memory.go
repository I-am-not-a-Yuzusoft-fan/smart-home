package api

import (
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/store"
)

type agentMemo struct {
	Note   string `json:"note"`
	Minute *int   `json:"minute"`
	Target *bool  `json:"target"`
	Muted  bool   `json:"muted"`
}

type agentItem struct {
	controls    []control.CapabilitySpec
	Schedulable bool        `json:"schedulable,omitempty"`
	ID          uuid.UUID   `json:"id"`
	Name        string      `json:"name"`
	Room        string      `json:"room"`
	RoomHash    string      `json:"roomHash"`
	X           float64     `json:"x"`
	Y           float64     `json:"y"`
	TypeKey     string      `json:"typeKey"`
	Kind        string      `json:"kind"`
	TypeName    string      `json:"typeName"`
	Status      string      `json:"status"`
	On          *bool       `json:"on"`
	Updated     *time.Time  `json:"updated"`
	Lamp        bool        `json:"lamp"`
	Memo        agentMemo   `json:"memo"`
	Done        bool        `json:"done"`
	Due         bool        `json:"due"`
	Habit       *agentHabit `json:"habit,omitempty"`
}

type agentDashboard struct {
	PublishedRoutineID *uuid.UUID   `json:"publishedRoutineId,omitempty"`
	Routines           []dotRoutine `json:"routines,omitempty"`
	Notices            []dotNotice  `json:"notices,omitempty"`
	Revision           int64        `json:"revision"`
	Tools              agentTools   `json:"tools"`
	Zone               string       `json:"zone"`
	Now                time.Time    `json:"now"`
	LearningSince      *time.Time   `json:"learningSince,omitempty"`
	Items              []agentItem  `json:"items"`
	Entries            []dotEntry   `json:"entries,omitempty"`
}

func (a *agentRequest) dashboard() (any, error) {
	result := agentDashboard{Revision: a.revision, Tools: a.tools, Zone: a.now.Location().String(), Now: a.now,
		Items: []agentItem{}, LearningSince: a.learnFrom}
	if !a.tools.Enabled || !a.tools.Inventory {
		return result, nil
	}
	rows, err := a.catalog(nil)
	if err != nil {
		return nil, err
	}
	result.Items = rows
	result.Entries = a.dotEntries()
	if a.tools.Learn && a.learnFrom != nil {
		if err := a.attachHabits(rows); err != nil {
			return nil, err
		}
	}
	if a.tools.Dot {
		result.Notices = a.notices(rows)
		if a.account.Role == "admin" {
			result.Routines = a.routines
		}
	}
	return result, nil
}

// Project a small, typed inventory. Never expose device credentials, custom
// attributes, another member's memo, or even an ID outside the viewer's scope.
func (a *agentRequest) catalog(id *uuid.UUID) ([]agentItem, error) {
	if !a.tools.Enabled || !a.tools.Inventory {
		return nil, agentDenied()
	}
	rows, err := a.tx.Query(a.ctx, `
        SELECT i.id,i.name,COALESCE(r.name,''),COALESCE(i.room_hash,''),i.x,i.y,i.type_key,t.kind,t.name,
               COALESCE(i.status,'normal'),COALESCE(t.driver='simulator',false) AND NOT COALESCE(i.attrs ? 'binding',false),`+dotBoundLamp+`,
               CASE WHEN cs.source<>'timeout' AND jsonb_typeof(cs.value)='boolean' THEN cs.value::boolean END,cs.updated_at,
               COALESCE(m.note,''),m.remind_minute,m.target_on,COALESCE(m.muted,false),
               COALESCE(m.done_date=$4::text::date,false),m.snooze_until, CASE WHEN $5 THEN t.capabilities END
        FROM item i JOIN item_type t ON t.key=i.type_key
        LEFT JOIN room_name r ON r.household_id=i.household_id AND r.polygon_hash=i.room_hash
        LEFT JOIN capability_state cs ON cs.item_id=i.id AND cs.capability_key='on'
        LEFT JOIN agent_memo m ON m.owner_id=$1 AND m.household_id=i.household_id AND m.item_id=i.id
        WHERE i.household_id=$2 AND ($3::uuid IS NULL OR i.id=$3)
        ORDER BY i.name,i.id`, a.user, a.home, id, a.now.Format(time.DateOnly), a.tools.Dot && a.tools.Control)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]agentItem, 0)
	for rows.Next() {
		var i agentItem
		var simulated, bound bool
		var snoozed *time.Time
		if err := rows.Scan(&i.ID, &i.Name, &i.Room, &i.RoomHash, &i.X, &i.Y, &i.TypeKey, &i.Kind, &i.TypeName, &i.Status, &simulated, &bound,
			&i.On, &i.Updated, &i.Memo.Note, &i.Memo.Minute, &i.Memo.Target, &i.Memo.Muted, &i.Done, &snoozed, &i.controls); err != nil {
			return nil, err
		}
		if !store.CanViewItem(a.ctx, i.ID) {
			continue
		}
		i.controls = dotCapabilities(i, simulated, bound && a.cloud && a.tools.Physical)
		i.Schedulable = i.Status == "normal" && i.Kind == "device" && !watchAppliance(i) && (simulated && routineType(i.TypeKey) || bound && a.cloud && a.tools.Control && a.tools.Physical)
		switch i.TypeKey {
		case "ceiling_light", "lamp", "desk_lamp", "light_strip":
			i.Lamp = i.Kind == "device" && simulated && i.Status == "normal" && (a.account.Role == "admin" || i.RoomHash != "")
		}
		if !a.tools.Memory {
			i.Memo.Note = ""
		}
		if !a.tools.Learn {
			i.Memo.Muted = false
		}
		if !a.tools.Reminders {
			i.Memo.Minute = nil
			i.Done = false
		}
		if !a.tools.Lights {
			i.Memo.Target = nil
		}
		if m := i.Memo.Minute; m != nil && !i.Done {
			elapsed := a.now.Hour()*60 + a.now.Minute() - *m
			i.Due = elapsed >= 0 && elapsed < 60 && (snoozed == nil || !a.now.Before(*snoozed))
		}
		out = append(out, i)
	}
	return out, rows.Err()
}

func (a *agentRequest) checkItemAccess(id uuid.UUID) error {
	if id == uuid.Nil || !store.CanViewItem(a.ctx, id) {
		return agentMissing()
	}
	if !a.tools.Enabled || !a.tools.Inventory {
		return agentDenied()
	}
	return nil
}

func (a *agentRequest) item(id uuid.UUID) (agentItem, error) {
	if err := a.checkItemAccess(id); err != nil {
		return agentItem{}, err
	}
	items, err := a.catalog(&id)
	if err != nil {
		return agentItem{}, err
	}
	if len(items) != 1 {
		return agentItem{}, agentMissing()
	}
	return items[0], nil
}

func (a *agentRequest) pathItem() (agentItem, error) {
	id, err := uuid.Parse(chi.URLParam(a.req, "id"))
	if err != nil {
		return agentItem{}, agentMissing()
	}
	return a.item(id)
}

func (a *agentRequest) saveMemo() (any, error) {
	i, err := a.pathItem()
	if err != nil {
		return nil, err
	}
	var m *agentMemo
	if err := a.decode(&m); err != nil {
		return nil, err
	}
	if m == nil {
		return nil, agentInvalid("请提供记忆内容。")
	}
	if !a.tools.Memory && !(a.tools.Learn && i.Kind == "device") ||
		m.Note != "" && !a.tools.Memory || m.Minute != nil && !a.tools.Reminders || m.Muted && (!a.tools.Learn || i.Kind != "device") ||
		m.Target != nil && (!a.tools.Lights || !i.Lamp || !store.CanControlItem(a.ctx, i.ID, "on", *m.Target)) {
		return nil, agentDenied()
	}
	m.Note = strings.TrimSpace(m.Note)
	if utf8.RuneCountInString(m.Note) > 200 || strings.IndexFunc(m.Note, unicode.IsControl) >= 0 {
		return nil, agentInvalid("备注请使用 200 字以内的单行文本。")
	}
	if m.Minute != nil && (*m.Minute < 0 || *m.Minute >= 1440) || m.Target != nil && m.Minute == nil {
		return nil, agentInvalid("请选择住宅当地时间，灯光建议必须关联提醒。")
	}
	if *m == (agentMemo{}) && !(a.tools.Learn && i.Kind == "device") {
		_, err = a.tx.Exec(a.ctx, `DELETE FROM agent_memo WHERE owner_id=$1 AND household_id=$2 AND item_id=$3`, a.user, a.home, i.ID)
	} else {
		_, err = a.tx.Exec(a.ctx, `INSERT INTO agent_memo (owner_id,household_id,item_id,note,remind_minute,target_on,muted)
        VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (owner_id,household_id,item_id) DO UPDATE
        SET note=EXCLUDED.note,remind_minute=EXCLUDED.remind_minute,target_on=EXCLUDED.target_on,
            learn_after=CASE WHEN agent_memo.muted AND NOT EXCLUDED.muted THEN clock_timestamp() ELSE agent_memo.learn_after END,
            muted=EXCLUDED.muted,
            done_date=CASE WHEN agent_memo.remind_minute=EXCLUDED.remind_minute THEN agent_memo.done_date END,
            snooze_until=CASE WHEN agent_memo.remind_minute=EXCLUDED.remind_minute THEN agent_memo.snooze_until END`,
			a.user, a.home, i.ID, m.Note, m.Minute, m.Target, m.Muted)
	}
	if err != nil {
		return nil, err
	}
	return a.save()
}
