package device

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"sync"

	"github.com/google/uuid"
)

// itemEntry 是单台设备的适配器槽位。
//
// 展示层与 HTTP 层没有按物品串行化命令，所以锁必须落在 MultiAdapter 里：
// 同一物品的「查缓存 → Open → Dispatch」全程持锁，绑定变化时关闭旧适配器
// 也在此锁内，避免命令打到刚被关掉的连接上。不同物品之间互不阻塞。
type itemEntry struct {
	mu         sync.Mutex
	closed     bool
	loaded     bool
	driverName string
	binding    string
	adapter    Adapter
}

// MultiAdapter 按 item_type.driver 把命令路由到注册表里的驱动。
//
// 控制层只看到 Adapter.Dispatch；驱动名来自控制层读取的类型模板，
// 绑定信息来自物品 attrs 里的 binding 子对象。
type MultiAdapter struct {
	registry *Registry

	mu      sync.Mutex
	closed  bool
	entries map[uuid.UUID]*itemEntry
	// closeErrs 暂存 rebind 时旧适配器的关闭错误，留给 Close 一次性返回。
	closeErrs []error
	// TODO(#80): 真实驱动接入后，item 删除/类型改为 furniture 时应驱逐并关闭对应
	// entry；#77 只接模拟器，entry 里没有连接资源，暂不在删除路径上加工。
}

// NewMultiAdapter 用注册表构造复合适配器。
func NewMultiAdapter(registry *Registry) *MultiAdapter {
	return &MultiAdapter{
		registry: registry,
		entries:  make(map[uuid.UUID]*itemEntry),
	}
}

// Dispatch 路由到命令指定的驱动。
//
// 未知或未配置 driver 返回包装了 ErrUnavailable 的错误，控制层因此只写
// command_log、不写状态，也不会伪造成功。
func (m *MultiAdapter) Dispatch(ctx context.Context, command Command) (any, error) {
	if command.Driver == "" {
		return nil, fmt.Errorf("%w: 物品类型没有配置 driver", ErrUnavailable)
	}
	driver, ok := m.registry.Get(command.Driver)
	if !ok {
		return nil, fmt.Errorf("%w: 未知驱动 %q", ErrUnavailable, command.Driver)
	}

	entry, err := m.entryFor(command.ItemID)
	if err != nil {
		return nil, err
	}
	entry.mu.Lock()
	defer entry.mu.Unlock()
	if entry.closed {
		return nil, fmt.Errorf("%w: 设备适配器已关闭", ErrUnavailable)
	}

	fingerprint := bindingFingerprint(command.Binding)
	if entry.loaded && entry.driverName == command.Driver && entry.binding == fingerprint {
		return entry.adapter.Dispatch(ctx, command)
	}

	adapter, err := driver.Open(ctx, command.Binding)
	if err != nil {
		return nil, err
	}
	if adapter == nil {
		return nil, fmt.Errorf("%w: 驱动 %q 没有返回适配器", ErrUnavailable, command.Driver)
	}

	stale := entry.adapter
	entry.adapter = adapter
	entry.driverName = command.Driver
	entry.binding = fingerprint
	entry.loaded = true

	// 旧适配器此刻不可能还有在途命令：同物品的 Dispatch 都在 entry.mu 内。
	// 驱动可能对同一物品返回同一个共享实例（例如 mock/模拟器），这时不能关，
	// 否则下一条命令会打到已关闭的连接上。
	if stale != nil && !sameAdapter(stale, adapter) {
		if err := closeAdapter(stale); err != nil {
			m.recordCloseError(err)
		}
	}

	return adapter.Dispatch(ctx, command)
}

func (m *MultiAdapter) entryFor(itemID uuid.UUID) (*itemEntry, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return nil, fmt.Errorf("%w: 设备适配器已关闭", ErrUnavailable)
	}
	entry, ok := m.entries[itemID]
	if !ok {
		entry = &itemEntry{}
		m.entries[itemID] = entry
	}
	return entry, nil
}

// Probe 用驱动工厂探测绑定，不创建/缓存 Adapter，也不触碰状态与命令日志。
func (m *MultiAdapter) Probe(ctx context.Context, driverName string, binding Binding) (ProbeResult, error) {
	if driverName == "" {
		return ProbeResult{}, NewValidationError("类型没有配置 driver")
	}
	driver, ok := m.registry.Get(driverName)
	if !ok {
		return ProbeResult{}, NewValidationError("未知驱动 %q", driverName)
	}
	return driver.Probe(ctx, binding)
}

// Pair 调用需要配对的驱动（如 HomeKit）。setupCode 只在此调用内使用。
func (m *MultiAdapter) Pair(ctx context.Context, driverName string, binding Binding, setupCode string) (ProbeResult, error) {
	if driverName == "" {
		return ProbeResult{}, NewValidationError("类型没有配置 driver")
	}
	driver, ok := m.registry.Get(driverName)
	if !ok {
		return ProbeResult{}, NewValidationError("未知驱动 %q", driverName)
	}
	pairer, ok := driver.(Pairer)
	if !ok {
		return ProbeResult{}, NewValidationError("驱动 %q 不支持配对", driverName)
	}
	return pairer.Pair(ctx, binding, setupCode)
}

// TunableSimulator 从已注册驱动里取得模拟器调参能力，供 /api/sim/config 复用。
func (m *MultiAdapter) TunableSimulator() (TunableSimulator, bool) {
	for _, name := range m.registry.Names() {
		driver, ok := m.registry.Get(name)
		if !ok {
			continue
		}
		provider, ok := driver.(TunableSimulatorProvider)
		if !ok {
			continue
		}
		if tunable, ok := provider.TunableSimulator(); ok && tunable != nil {
			return tunable, true
		}
	}
	return nil, false
}

// Close 关闭本适配器为各物品打开过的实例，并把关闭错误交给调用方。
// 驱动工厂本身由 Registry.Close 关闭。
func (m *MultiAdapter) Close() error {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil
	}
	m.closed = true
	errs := append([]error(nil), m.closeErrs...)
	m.closeErrs = nil
	entries := make([]*itemEntry, 0, len(m.entries))
	for _, entry := range m.entries {
		entries = append(entries, entry)
	}
	m.entries = make(map[uuid.UUID]*itemEntry)
	m.mu.Unlock()

	released := make([]Adapter, 0, len(entries))
	for _, entry := range entries {
		entry.mu.Lock()
		entry.closed = true
		if entry.loaded {
			released = append(released, entry.adapter)
			entry.loaded = false
			entry.adapter = nil
		}
		entry.mu.Unlock()
	}

	seen := make(map[uintptr]bool)
	for _, adapter := range released {
		// 驱动可以给多台物品共享同一个 Adapter；同一实例只关闭一次。
		if id, ok := adapterIdentity(adapter); ok {
			if seen[id] {
				continue
			}
			seen[id] = true
		}
		if err := closeAdapter(adapter); err != nil {
			errs = append(errs, err)
		}
	}

	// 关闭过程中在途命令可能刚记录 rebind 失败：等完 entry 锁后再收一次。
	m.mu.Lock()
	errs = append(errs, m.closeErrs...)
	m.closeErrs = nil
	m.mu.Unlock()

	return errors.Join(errs...)
}

// closeAdapter 只在适配器实现 Close 时调用。
func closeAdapter(adapter Adapter) error {
	if adapter == nil {
		return nil
	}
	if closer, ok := adapter.(interface{ Close() error }); ok {
		return closer.Close()
	}
	return nil
}

func (m *MultiAdapter) recordCloseError(err error) {
	if err == nil {
		return
	}
	m.mu.Lock()
	m.closeErrs = append(m.closeErrs, err)
	m.mu.Unlock()
}

// sameAdapter 判断驱动是否对同一物品返回了同一个实例。
// 只对可比较的动态类型下结论；不可比较时按不同实例处理（宁可多关一次）。
func sameAdapter(a, b Adapter) bool {
	if a == nil || b == nil {
		return false
	}
	va, vb := reflect.ValueOf(a), reflect.ValueOf(b)
	if va.Type() != vb.Type() || !va.Type().Comparable() {
		return false
	}
	return va.Interface() == vb.Interface()
}

// adapterIdentity 为指针/引用类型适配器提供可比较的身份，用于去重关闭。
func adapterIdentity(adapter Adapter) (uintptr, bool) {
	if adapter == nil {
		return 0, false
	}
	value := reflect.ValueOf(adapter)
	switch value.Kind() {
	case reflect.Ptr, reflect.Chan, reflect.Map, reflect.Func, reflect.UnsafePointer:
		return value.Pointer(), true
	default:
		return 0, false
	}
}

// bindingFingerprint 用于判断绑定是否变化。encoding/json 对 map key 排序，
// 同一个绑定每次得到相同的字符串。
func bindingFingerprint(binding Binding) string {
	if len(binding) == 0 {
		return ""
	}
	raw, err := json.Marshal(binding)
	if err != nil {
		return fmt.Sprintf("%v", binding)
	}
	return string(raw)
}
