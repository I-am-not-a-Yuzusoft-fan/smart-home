package api

import (
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
)

// Routines are private, bounded data inside agent_profile. Only this route can
// turn a proposal into a published routine. A reminder has no execution path.
type routineInput struct {
	Title   string          `json:"title"`
	Repeat  string          `json:"repeat"`
	Date    string          `json:"date,omitempty"`
	Actions []routineAction `json:"actions"`
}
type routineAction struct {
	Item   uuid.UUID `json:"itemId"`
	Minute *int      `json:"minute"`
	On     *bool     `json:"on"`
}
type routineTarget struct {
	Name  string `json:"name"`
	Room  string `json:"room"`
	Type  string `json:"type"`
	Stamp string `json:"stamp"`
}
type dotRoutine struct {
	Physical bool `json:"physical,omitempty"`
	routineInput
	ID        uuid.UUID       `json:"id"`
	Zone      string          `json:"zone"`
	Access    string          `json:"access"`
	Targets   []routineTarget `json:"targets"`
	Start     string          `json:"start"`
	Paused    bool            `json:"paused"`
	LastDate  string          `json:"lastDate,omitempty"`
	LastSlot  int             `json:"lastSlot"`
	Status    string          `json:"status,omitempty"`
	Completed int             `json:"completed"`
	Block     *routineBlock   `json:"block,omitempty"`
	Recovered []int           `json:"recovered,omitempty"`
}

func routineType(key string) bool {
	switch key {
	case "lamp", "desk_lamp", "light_strip", "ceiling_light", "humidifier", "purifier", "fan", "smart_window", "curtain":
		return true
	}
	return false
}
func watchAppliance(i agentItem) bool {
	return containsAny(strings.ToLower(i.Name+" "+i.TypeName+" "+i.TypeKey+" "+i.Memo.Note),
		"微波炉", "烤箱", "电磁炉", "电热", "取暖", "加热", "熨斗", "燃气", "炉灶", "热水壶", "microwave", "oven", "heater")
}

type dotNotice struct {
	Item uuid.UUID `json:"itemId"`
	Kind string    `json:"kind"`
	Text string    `json:"text"`
	On   *bool     `json:"on,omitempty"`
}

func (a *agentRequest) notices(items []agentItem) []dotNotice {
	var result []dotNotice
	at := a.now.Hour()*60 + a.now.Minute()
	for _, i := range items {
		if i.Kind != "device" {
			continue
		}
		if watchAppliance(i) {
			// Report the last observation rather than claiming a real appliance is safe.
			msg := "状态未知，请现场核对。"
			if i.Status == "normal" && i.On != nil && i.Updated != nil {
				if !*i.On {
					continue
				}
				msg = fmt.Sprintf("上次记录为开启（%s），请核对是否已关闭。", i.Updated.In(a.now.Location()).Format("01-02 15:04"))
			}
			result = append(result, dotNotice{Item: i.ID, Kind: "safety", Text: msg})
			continue
		}
		h := i.Habit
		if h == nil || h.Target == nil || i.Status != "normal" || i.On == nil || *i.On == *h.Target || at < h.Minute || at >= h.Minute+30 {
			continue
		}
		result = append(result, dotNotice{Item: i.ID, Kind: "habit", Text: fmt.Sprintf("过去有 %d 天在 %02d:%02d 这半小时手动%s，现在也要%s吗？", h.Days, h.Minute/60, h.Minute%60, h.Text, h.Text), On: h.Target})
	}
	return result
}

const dotBoundLamp = `coalesce(i.type_key='mijia_desk_lamp' AND t.driver='mijia-lan' AND i.attrs#>>'{binding,householdId}'=i.household_id::text AND physical_target_key(i.type_key,i.attrs) IS NOT NULL,false)`

// Snapshot the target, including its room and device type. Never expose driver
// configuration, binding data or other users' records in a proposal.
const routineStamp = `encode(sha256(convert_to(jsonb_build_array(i.name,i.type_key,i.room_hash,r.name,t.capabilities_version,physical_target_key(i.type_key,i.attrs),extract(epoch from i.updated_at))::text,'UTF8')),'hex')`

func (a *agentRequest) prepareRoutine(d routineInput) (dotRoutine, error) {
	var v dotRoutine
	d.Title = strings.TrimSpace(d.Title)
	if d.Title == "" || utf8.RuneCountInString(d.Title) > 40 || strings.IndexFunc(d.Title, unicode.IsControl) >= 0 || len(d.Actions) < 1 || len(d.Actions) > 12 ||
		!slices.Contains([]string{"daily", "weekdays", "weekends", "once"}, d.Repeat) || (d.Repeat == "once") != (d.Date != "") {
		return v, agentInvalid("请设置标题、重复周期及 1 至 12 个步骤。")
	}
	v = dotRoutine{routineInput: d, Zone: a.account.TimeZone, Access: a.account.AccessRevision, LastSlot: -1}
	items, err := a.catalog(nil)
	if err != nil {
		return v, err
	}
	byID := make(map[uuid.UUID]agentItem)
	for _, i := range items {
		byID[i.ID] = i
	}
	prev := -1
	used := map[uuid.UUID]bool{}
	for _, act := range d.Actions {
		i, ok := byID[act.Item]
		if !ok || !i.Schedulable {
			return v, agentInvalid("设备不存在、未授权或不支持定时执行。请改用本家庭的模拟灯、风扇、净化器、加湿器、窗帘或电动推窗器。")
		}
		if act.On == nil || act.Minute == nil || *act.Minute < 0 || *act.Minute >= 1440 || *act.Minute < prev {
			return v, agentInvalid("每一步需指定开关状态，并按同一天从早到晚排列。")
		}
		if prev != *act.Minute {
			clear(used)
		}
		if used[act.Item] {
			return v, agentInvalid("同一设备在同一分钟只能操作一次。")
		}
		prev = *act.Minute
		used[act.Item] = true
		physical := i.TypeKey == "mijia_desk_lamp"
		v.Physical = v.Physical || physical
		target := routineTarget{Name: i.Name, Room: i.Room, Type: i.TypeKey}
		err = a.tx.QueryRow(a.ctx, `SELECT `+routineStamp+` FROM item i JOIN item_type t ON t.key=i.type_key
			LEFT JOIN room_name r ON r.household_id=i.household_id AND r.polygon_hash=i.room_hash
			WHERE i.household_id=$1 AND i.id=$2 AND i.name=$3 AND i.type_key=$4 AND COALESCE(r.name,'')=$5
			AND (CASE WHEN $6::boolean THEN `+dotBoundLamp+` ELSE t.driver='simulator' AND NOT(i.attrs?'binding') END)
			AND coalesce(i.status,'normal')='normal' FOR SHARE OF i`, a.home, i.ID, i.Name, i.TypeKey, i.Room, physical).Scan(&target.Stamp)
		if err != nil {
			return v, agentStale()
		}
		v.Targets = append(v.Targets, target)
	}
	today := a.now.Format(time.DateOnly)
	first := *d.Actions[0].Minute
	if d.Date != "" {
		when, err := time.ParseInLocation(time.DateOnly, d.Date, a.now.Location())
		if err != nil || d.Date < today || d.Date == today && first <= a.now.Hour()*60+a.now.Minute() || when.After(a.now.AddDate(1, 0, 0)) {
			return v, agentInvalid("单次任务需在未来一年内，至少从下一分钟开始。")
		}
		v.Start = d.Date
	} else {
		day := a.now
		if first <= day.Hour()*60+day.Minute() {
			day = day.AddDate(0, 0, 1)
		}
		for !v.includes(day) {
			day = day.AddDate(0, 0, 1)
		}
		v.Start = day.Format(time.DateOnly)
	}
	return v, nil
}

func (r dotRoutine) includes(day time.Time) bool {
	weekend := day.Weekday() == time.Saturday || day.Weekday() == time.Sunday
	return r.Repeat == "daily" || r.Repeat == "weekdays" && !weekend || r.Repeat == "weekends" && weekend || r.Repeat == "once" && r.Date == day.Format(time.DateOnly)
}

func (a *agentRequest) canManageRoutines() bool {
	return a.tools.Enabled && a.tools.Dot && a.tools.Inventory && a.account.Role == "admin" && !a.account.Panel
}

// The scene sidebar reads the same private jobs as Dot, never the journal,
// inventory or another account's automations. No second schedule is created.
func (a *agentRequest) routineList() (any, error) {
	if !a.canManageRoutines() {
		return nil, agentDenied()
	}
	return map[string]any{"revision": a.revision, "routines": a.routines}, nil
}

func (a *agentRequest) routine() (any, error) {
	if !a.canManageRoutines() {
		return nil, agentDenied()
	}
	var in struct {
		Op       string        `json:"op"`
		ID       uuid.UUID     `json:"id"`
		Draft    *routineInput `json:"draft"`
		Token    uuid.UUID     `json:"token"`
		Physical bool          `json:"confirmPhysical"`
	}
	if err := a.decode(&in); err != nil {
		return nil, err
	}
	index := slices.IndexFunc(a.routines, func(r dotRoutine) bool { return r.ID == in.ID })
	if in.ID != uuid.Nil && index < 0 {
		return nil, agentMissing()
	}
	if in.Op == "pause" || in.Op == "remove" {
		if index < 0 {
			return nil, agentMissing()
		}
		if in.Op == "pause" {
			a.routines[index].Paused = true
		} else {
			a.routines = slices.Delete(a.routines, index, index+1)
		}
		return a.save()
	}
	if in.Draft == nil || !(in.Op == "preview" && in.Token == uuid.Nil || in.Op == "publish" && in.Token != uuid.Nil) {
		return nil, agentInvalid("请先预览，再确认发布。")
	}
	if index < 0 && len(a.routines) >= 16 {
		return nil, agentInvalid("每人最多保存 16 个定时任务。")
	}
	v, err := a.prepareRoutine(*in.Draft)
	if err != nil {
		return nil, err
	}
	if in.Op == "publish" && v.Physical != in.Physical {
		return nil, agentDenied()
	}
	v.ID = in.ID
	for n, old := range a.routines {
		if n == index || old.Paused {
			continue
		}
		for _, one := range v.Actions {
			for _, other := range old.Actions {
				if one.Item == other.Item && *one.Minute == *other.Minute && overlaps(old, v) {
					return nil, agentInvalid("同一时刻已有该设备的任务，请编辑原任务或更改时间。")
				}
			}
		}
	}
	ticket, err := a.approve("dot-routine", v, in.Token)
	if err != nil {
		return nil, err
	}
	if in.Op == "preview" {
		return map[string]any{"routine": v, "token": ticket.Token, "expires": ticket.Expires}, nil
	}
	v.ID = uuid.New() // Replacing a task invalidates an in-flight job for the previous version.
	if index < 0 {
		a.routines = append(a.routines, v)
	} else {
		a.routines[index] = v
	}
	a.tools.Schedule = true
	dashboard, err := a.save()
	if err != nil {
		return nil, err
	}
	// A published revision always receives a new ID. The owning session
	// must not guess it from the final array index or a possibly duplicate title.
	result := dashboard.(agentDashboard)
	result.PublishedRoutineID = &v.ID
	return result, nil
}

func overlaps(a, b dotRoutine) bool {
	if a.Date != "" {
		d, _ := time.Parse(time.DateOnly, a.Date)
		return a.Date >= b.Start && b.includes(d)
	}
	if b.Date != "" {
		return overlaps(b, a)
	}
	return a.Repeat == "daily" || b.Repeat == "daily" || a.Repeat == b.Repeat
}
