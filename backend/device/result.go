package device

// ReportedValue 表示 Dispatch 的返回值来自设备实测回读，而不是对命令目标值的回显。
//
// 控制层据此把 capability_state、state_history 与 WS 广播的 source 写成 "device"；
// 只发不读的驱动仍返回普通值，source 保持 manual/automation。
type ReportedValue struct {
	Value any
}
