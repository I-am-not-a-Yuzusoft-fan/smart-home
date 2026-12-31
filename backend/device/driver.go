package device

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"sync"
	"time"
)

// Binding 是单台设备的非敏感绑定信息（型号、device id、IP 等），来自 item.attrs.binding。
// 凭据（token）不属于 Binding：它只存在本地未入库配置里。
type Binding map[string]any

// ProbeResult 是连接探测的分类结果。
//
// 探测是配置/诊断入口，不是业务命令：它不写 capability_state、state_history 或 command_log。
// Code 留给后续接入向导区分「IP 不可达 / token 错误 / 型号不支持」。
type ProbeResult struct {
	OK      bool
	Code    string
	Message string
}

// Driver 是编译期注册的驱动工厂。
//
// 控制层不依赖 Driver，只依赖 Adapter.Dispatch；驱动负责把协议细节
// （连接、编解码、回读）归一化成现有 DEVICE_UNAVAILABLE / DEVICE_TIMEOUT 语义。
type Driver interface {
	// Name 返回 item_type.driver 上使用的稳定驱动名。
	Name() string
	// Probe 用绑定信息测试连接，不产生业务状态。
	Probe(ctx context.Context, binding Binding) (ProbeResult, error)
	// Open 按绑定创建（或取出）该设备的 Adapter。
	Open(ctx context.Context, binding Binding) (Adapter, error)
	// Close 释放驱动持有的资源。
	Close() error
}

// Pairer 是驱动的可选能力：需要一次性配对流程的设备（如 HomeKit）实现它。
// setupCode 是短期凭据，只在调用中使用，不得持久化或回显。
type Pairer interface {
	Pair(ctx context.Context, binding Binding, setupCode string) (ProbeResult, error)
}

// StatePoller 是驱动的可选能力：主动读回设备当前完整状态快照，
// 用于检测物理按键或外部 App 改动并回传给前端。
type StatePoller interface {
	PollState(ctx context.Context, binding Binding) (map[string]any, error)
}

var (
	// ErrDriverExists 表示同名驱动已注册。
	ErrDriverExists = errors.New("驱动已注册")
	// ErrDriverNotFound 表示注册表里没有这个驱动名。
	ErrDriverNotFound = errors.New("驱动未注册")
)

// Registry 保存驱动名到驱动工厂的映射。
//
// 这里是「插件」的唯一注册点：新增协议只需要注册一个 Driver，
// 控制层、策略层、接口层与数据模型都不需要改动。
type Registry struct {
	mu      sync.RWMutex
	drivers map[string]Driver
}

// NewRegistry 创建空注册表。
func NewRegistry() *Registry {
	return &Registry{drivers: make(map[string]Driver)}
}

// Register 注册一个驱动；驱动名重复视为接线错误，直接报错。
func (r *Registry) Register(driver Driver) error {
	if driver == nil {
		return errors.New("驱动不能为空")
	}
	name := driver.Name()
	if name == "" {
		return errors.New("驱动名不能为空")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, exists := r.drivers[name]; exists {
		return fmt.Errorf("%w: %s", ErrDriverExists, name)
	}
	r.drivers[name] = driver
	return nil
}

// Get 按驱动名取出驱动工厂。
func (r *Registry) Get(name string) (Driver, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	driver, ok := r.drivers[name]
	return driver, ok
}

// Names 返回已注册驱动名（排序后），便于诊断与测试。
func (r *Registry) Names() []string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	names := make([]string, 0, len(r.drivers))
	for name := range r.drivers {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

// Close 关闭全部驱动。注册表关闭后不应再接收命令。
func (r *Registry) Close() error {
	r.mu.Lock()
	drivers := make([]Driver, 0, len(r.drivers))
	for _, driver := range r.drivers {
		drivers = append(drivers, driver)
	}
	r.drivers = make(map[string]Driver)
	r.mu.Unlock()

	var errs []error
	for _, driver := range drivers {
		if err := driver.Close(); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// SimulatorDriver 把内置模拟器包装成第一个驱动。
//
// 模拟器是内置驱动：它不连接硬件，Open 永远返回同一个可调参的 Adapter，
// 因此 /api/sim/config 在复合 Adapter 下仍然作用于现有演示设备。
// 它不会被当作未知/未配置 driver 的兜底。
type SimulatorDriver struct {
	adapter *SimulatorAdapter
}

// NewSimulatorDriver 用共享的模拟器适配器构造驱动。
func NewSimulatorDriver(adapter *SimulatorAdapter) *SimulatorDriver {
	return &SimulatorDriver{adapter: adapter}
}

func (d *SimulatorDriver) Name() string { return "simulator" }

func (d *SimulatorDriver) Probe(_ context.Context, _ Binding) (ProbeResult, error) {
	return ProbeResult{OK: true, Message: "模拟器可用"}, nil
}

func (d *SimulatorDriver) Open(_ context.Context, _ Binding) (Adapter, error) {
	return d.adapter, nil
}

func (d *SimulatorDriver) Close() error { return nil }

// TunableSimulator 是模拟器可选能力：动态调整延迟与失败率。
// 控制层通过 AsTunableSimulator 取用，不再断言 *SimulatorAdapter。
type TunableSimulator interface {
	Config() SimulatorConfig
	UpdateConfig(delay time.Duration, failureRate float64) SimulatorConfig
}

// TunableSimulatorProvider 让复合适配器把底层可调参适配器透出来。
type TunableSimulatorProvider interface {
	TunableSimulator() (TunableSimulator, bool)
}

// AsTunableSimulator 在单适配器与复合适配器两种形态下取得模拟器可调参能力。
func AsTunableSimulator(adapter Adapter) (TunableSimulator, bool) {
	if tunable, ok := adapter.(TunableSimulator); ok {
		return tunable, true
	}
	if provider, ok := adapter.(TunableSimulatorProvider); ok {
		return provider.TunableSimulator()
	}
	return nil, false
}

// TunableSimulator 暴露给 MultiAdapter，避免控制层按具体类型断言。
func (d *SimulatorDriver) TunableSimulator() (TunableSimulator, bool) {
	if d.adapter == nil {
		return nil, false
	}
	return d.adapter, true
}
