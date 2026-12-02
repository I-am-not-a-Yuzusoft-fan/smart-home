package control_test

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/control"
	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
)

type failSwitchAdapter struct {
	inner device.Adapter
	fail  bool
}

func (a *failSwitchAdapter) Dispatch(ctx context.Context, command device.Command) (any, error) {
	if a.fail {
		return nil, device.ErrUnavailable
	}
	return a.inner.Dispatch(ctx, command)
}

// 下发失败的手动命令没有真正改变设备，不能占据 30 分钟让位窗口去压自动策略。
func TestFailedManualCommandDoesNotTakeOver(t *testing.T) {
	pool := openTestPool(t)
	lightID := uuid.MustParse("00000000-0000-4000-8000-000000000301")
	adminID := uuid.MustParse("00000000-0000-4000-8000-000000000001")

	adapter := &failSwitchAdapter{inner: device.NewSimulatorAdapter(0, 0), fail: true}
	handler := control.NewCommandHandler(pool, adapter, time.Second)

	if _, err := handler.Handle(context.Background(), control.Command{
		RequestID: uuid.New(), ItemID: lightID, CapabilityKey: "on",
		Value: true, Source: "manual", CreatedBy: adminID,
	}); err == nil {
		t.Fatal("设备不可用时手动命令应失败")
	}

	adapter.fail = false
	if _, err := handler.Handle(context.Background(), control.Command{
		RequestID: uuid.New(), ItemID: lightID, CapabilityKey: "on",
		Value: false, Source: "automation", CreatedBy: adminID,
	}); err != nil {
		t.Fatalf("失败的手动命令不应占据让位窗口，自动策略应放行：%v", err)
	}
}
