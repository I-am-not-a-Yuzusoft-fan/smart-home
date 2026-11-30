package policy

import (
	"encoding/json"
	"fmt"
	"sort"
	"time"
)

const MinLogsForHabits = 20

// HabitLogInput 是策略层挖掘习惯所需的最小日志输入（与存储层解耦）。
type HabitLogInput struct {
	ItemID        string
	ItemName      string
	RoomName      string
	CapabilityKey string
	CapName       string
	Unit          string
	Target        json.RawMessage
	CreatedAt     time.Time
}

// HabitSuggestion 是一条可解释、可一键执行的习惯建议（FR-9.3~9.5）。
type HabitSuggestion struct {
	Key           string `json:"key"`
	ItemID        string `json:"itemId"`
	ItemName      string `json:"itemName"`
	RoomName      string `json:"roomName,omitempty"`
	CapabilityKey string `json:"capabilityKey"`
	Capability    string `json:"capabilityName"`
	Value         any    `json:"value"`
	DisplayValue  string `json:"displayValue"`
	TimeSlot      string `json:"timeSlot"`
	Count         int    `json:"count"`
	LastSeen      string `json:"lastSeen"`
	Title         string `json:"title"`
	Explanation   string `json:"explanation"` // 纯确定性模板生成，严禁 LLM 自由编造
}

// HabitReport 是习惯挖掘响应。
type HabitReport struct {
	TotalOkLogs      int               `json:"totalOkLogs"`
	MinRequired      int               `json:"minRequired"`
	InsufficientData bool              `json:"insufficientData"`
	Message          string            `json:"message"`
	Suggestions      []HabitSuggestion `json:"suggestions"`
}

// MineHabits 从真实成功命令日志中挖掘高频时段习惯并生成确定性模板解释（FR-9.3~9.5）。
func MineHabits(logs []HabitLogInput, dismissed map[string]bool) HabitReport {
	report := HabitReport{
		TotalOkLogs: len(logs),
		MinRequired: MinLogsForHabits,
		Suggestions: make([]HabitSuggestion, 0),
	}
	if len(logs) < MinLogsForHabits {
		report.InsufficientData = true
		report.Message = fmt.Sprintf("数据不足：当前有效操作记录共 %d 条（需至少 %d 条），暂不生成习惯建议。", len(logs), MinLogsForHabits)
		return report
	}

	type bucket struct {
		key      string
		sample   HabitLogInput
		val      any
		disp     string
		slot     string
		count    int
		lastSeen time.Time
	}

	groups := make(map[string]*bucket)
	for _, row := range logs {
		if row.ItemID == "" || row.CapabilityKey == "" {
			continue
		}
		var val any
		if len(row.Target) > 0 {
			_ = json.Unmarshal(row.Target, &val)
		}
		if val == nil {
			continue
		}
		slotStart := (row.CreatedAt.Hour() / 2) * 2
		slot := fmt.Sprintf("%02d:00–%02d:00", slotStart, (slotStart+2)%24)
		valKey := string(row.Target)
		key := fmt.Sprintf("%s|%s|%s|%s", row.ItemID, row.CapabilityKey, valKey, slot)
		if dismissed[key] {
			continue
		}
		b, ok := groups[key]
		if !ok {
			b = &bucket{
				key:      key,
				sample:   row,
				val:      val,
				disp:     formatHabitValue(row.CapabilityKey, val, row.Unit),
				slot:     slot,
				lastSeen: row.CreatedAt,
			}
			groups[key] = b
		}
		b.count++
		if row.CreatedAt.After(b.lastSeen) {
			b.lastSeen = row.CreatedAt
		}
	}

	list := make([]*bucket, 0, len(groups))
	for _, b := range groups {
		if b.count >= 2 {
			list = append(list, b)
		}
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].count != list[j].count {
			return list[i].count > list[j].count
		}
		return list[i].lastSeen.After(list[j].lastSeen)
	})
	if len(list) > 5 {
		list = list[:5]
	}

	for _, b := range list {
		capLabel := b.sample.CapName
		if capLabel == "" {
			capLabel = b.sample.CapabilityKey
		}
		lastStr := b.lastSeen.Format("01-02 15:04")
		report.Suggestions = append(report.Suggestions, HabitSuggestion{
			Key:           b.key,
			ItemID:        b.sample.ItemID,
			ItemName:      b.sample.ItemName,
			RoomName:      b.sample.RoomName,
			CapabilityKey: b.sample.CapabilityKey,
			Capability:    capLabel,
			Value:         b.val,
			DisplayValue:  b.disp,
			TimeSlot:      b.slot,
			Count:         b.count,
			LastSeen:      lastStr,
			Title:         fmt.Sprintf("%s · %s → %s", b.sample.ItemName, capLabel, b.disp),
			Explanation: fmt.Sprintf(
				"根据真实操作记录：过去 30 天内你在 %s 共 %d 次将「%s」的「%s」设为「%s」（最近一次：%s）。",
				b.slot, b.count, b.sample.ItemName, capLabel, b.disp, lastStr,
			),
		})
	}

	if len(report.Suggestions) == 0 {
		report.Message = "当前未发现明显重复时段习惯，或建议均已被忽略。"
	} else {
		report.Message = fmt.Sprintf("已从 %d 条真实操作记录中挖掘出 %d 条可解释习惯建议。", len(logs), len(report.Suggestions))
	}
	return report
}

func formatHabitValue(capKey string, val any, unit string) string {
	switch v := val.(type) {
	case bool:
		if capKey == "locked" {
			if v {
				return "上锁"
			}
			return "解锁"
		}
		if v {
			return "开启"
		}
		return "关闭"
	case float64:
		if unit != "" {
			return fmt.Sprintf("%g %s", v, unit)
		}
		return fmt.Sprintf("%g", v)
	case string:
		switch v {
		case "cool":
			return "制冷"
		case "heat":
			return "制热"
		case "fan":
			return "送风"
		default:
			return v
		}
	default:
		return fmt.Sprintf("%v", v)
	}
}
