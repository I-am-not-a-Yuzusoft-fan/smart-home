package mijialan

import (
	"context"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
)

// Command 是米家台灯协议语义的一次写入。
//
// 指针字段表示「本次命令只改这一项」；nil 不覆盖设备当前值。
// 数值使用米家台灯的协议单位：brightness 1–100，color_temp 2700–6500 K。
type Command struct {
	Power      *bool
	Brightness *int
	ColorTemp  *int
}

// State 是台灯回报的完整状态快照。
type State struct {
	Power      bool
	Brightness int
	ColorTemp  int
}

// Transport 是协议实现的可替换边界。
//
// 当前只提供本地测试设备。真实硬件（MJTD01SYL）核验后暂缓：该型号是 Yeelight 系，
// 只有部分固件可开 LAN Control，否则只剩 HomeKit；详见 docs/notes/13。
// 将来拿到可 LAN 控制的设备，只需实现本接口并注册，控制层与数据库都不需要改。
type Transport interface {
	Probe(ctx context.Context, binding device.Binding) (device.ProbeResult, error)
	Send(ctx context.Context, command Command) (State, error)
	Close() error
}
