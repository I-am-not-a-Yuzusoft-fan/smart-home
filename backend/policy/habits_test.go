package policy

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestMineHabitsBoundariesAndDismissal(t *testing.T) {
	now := time.Date(2026, 11, 28, 21, 15, 0, 0, time.Local)

	// < 20 条记录必须提示数据不足
	few := make([]HabitLogInput, 10)
	r := MineHabits(few, nil)
	if !r.InsufficientData || len(r.Suggestions) != 0 {
		t.Fatalf("expected insufficientData for 10 logs, got %+v", r)
	}

	// 构造 24 条真实日志（3 个高频习惯，各 >= 4 次）
	logs := make([]HabitLogInput, 0, 24)
	for i := 0; i < 8; i++ {
		logs = append(logs, HabitLogInput{
			ItemID: "d1", ItemName: "客厅主灯", RoomName: "客厅",
			CapabilityKey: "on", CapName: "开关", Target: json.RawMessage(`true`),
			CreatedAt: now.AddDate(0, 0, -i),
		})
	}
	for i := 0; i < 8; i++ {
		logs = append(logs, HabitLogInput{
			ItemID: "d2", ItemName: "客厅空调", RoomName: "客厅",
			CapabilityKey: "target_temp", CapName: "目标温度", Unit: "℃", Target: json.RawMessage(`26`),
			CreatedAt: now.Add(-1 * time.Hour).AddDate(0, 0, -i),
		})
	}
	for i := 0; i < 8; i++ {
		logs = append(logs, HabitLogInput{
			ItemID: "d3", ItemName: "客厅窗帘", RoomName: "客厅",
			CapabilityKey: "position", CapName: "开合度", Unit: "%", Target: json.RawMessage(`0`),
			CreatedAt: now.Add(-2 * time.Hour).AddDate(0, 0, -i),
		})
	}

	r = MineHabits(logs, nil)
	if r.InsufficientData || len(r.Suggestions) < 3 {
		t.Fatalf("expected >= 3 suggestions, got %+v", r)
	}
	if !strings.Contains(r.Suggestions[0].Explanation, "根据真实操作记录") {
		t.Fatalf("expected grounded template explanation, got %q", r.Suggestions[0].Explanation)
	}

	// 忽略第一条建议后不再出现
	dismissed := map[string]bool{r.Suggestions[0].Key: true}
	r2 := MineHabits(logs, dismissed)
	for _, s := range r2.Suggestions {
		if s.Key == r.Suggestions[0].Key {
			t.Fatalf("dismissed suggestion %q should not reappear", s.Key)
		}
	}
}
