package control_test

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
)

func TestUserConfirmedAIOverridesOwnManualTakeoverOnly(t *testing.T) {
	pool := openTestPool(t)
	lightID := uuid.MustParse("00000000-0000-4000-8000-000000000301")
	adminID := uuid.MustParse("00000000-0000-4000-8000-000000000001")
	memberID := uuid.MustParse("00000000-0000-4000-8000-000000000002")

	now := time.Date(2026, 12, 31, 0, 1, 0, 0, time.UTC)
	cmdHandler := control.NewCommandHandler(pool, device.NewSimulatorAdapter(5*time.Millisecond, 0), time.Second)
	cmdHandler.Yields().SetNowFunc(func() time.Time { return now })

	// 1. 管理员手动关灯（建立 30 分钟手动接管窗口）
	if _, err := cmdHandler.Handle(context.Background(), control.Command{
		RequestID: uuid.New(), ItemID: lightID, CapabilityKey: "on", Value: false, Source: "manual", CreatedBy: adminID,
	}); err != nil {
		t.Fatalf("手动关灯失败: %v", err)
	}

	// 2. 2 分钟后，纯自动策略（UserConfirmedAI=false）仍必须让位
	now = now.Add(2 * time.Minute)
	_, err := cmdHandler.Handle(context.Background(), control.Command{
		RequestID: uuid.New(), ItemID: lightID, CapabilityKey: "on", Value: true, Source: "automation", CreatedBy: adminID,
	})
	var ce *control.CommandError
	if !errors.As(err, &ce) || ce.Code != "CONFLICT" || !strings.Contains(ce.Message, "手动接管中") {
		t.Fatalf("自动策略应遵守手动让位窗口，实际 %v", err)
	}

	// 3. 同一用户通过 AI 助手确认开灯（UserConfirmedAI=true）应成功放行，并保留 automation 审计来源
	reqID := uuid.New()
	if _, err := cmdHandler.Handle(context.Background(), control.Command{
		RequestID: reqID, ItemID: lightID, CapabilityKey: "on", Value: true,
		Source: "automation", UserConfirmedAI: true, CreatedBy: adminID,
	}); err != nil {
		t.Fatalf("本人确认的 AI 指令应覆盖本人普通手动接管窗口，实际失败: %v", err)
	}
	var loggedSource string
	var loggedBy uuid.UUID
	if err := pool.QueryRow(context.Background(), `SELECT source, created_by FROM command_log WHERE request_id=$1`, reqID).Scan(&loggedSource, &loggedBy); err != nil {
		t.Fatalf("查询命令审计日志失败: %v", err)
	}
	if loggedSource != "automation" || loggedBy != adminID {
		t.Fatalf("审计记录应保留 source=automation 且 created_by=%s，实际 source=%q created_by=%s", adminID, loggedSource, loggedBy)
	}

	// 4. 其他家庭成员手动关灯后，管理员通过 AI 助手确认开灯仍必须尊重对方手动接管并给出原因
	now = now.Add(1 * time.Minute)
	if _, err := cmdHandler.Handle(context.Background(), control.Command{
		RequestID: uuid.New(), ItemID: lightID, CapabilityKey: "on", Value: false, Source: "manual", CreatedBy: memberID,
	}); err != nil {
		t.Fatalf("家庭成员手动关灯失败: %v", err)
	}
	now = now.Add(2 * time.Minute)
	_, err = cmdHandler.Handle(context.Background(), control.Command{
		RequestID: uuid.New(), ItemID: lightID, CapabilityKey: "on", Value: true,
		Source: "automation", UserConfirmedAI: true, CreatedBy: adminID,
	})
	ce = nil
	if !errors.As(err, &ce) || ce.Code != "CONFLICT" || !strings.Contains(ce.Message, "其他家庭成员") || !strings.Contains(ce.Message, "剩余") {
		t.Fatalf("其他成员手动接管期间，AI 指令应被拒绝并说明剩余时间，实际 %v", err)
	}
}
