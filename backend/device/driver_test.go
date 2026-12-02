package device

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestRegistryRegisterAndLookup(t *testing.T) {
	registry := NewRegistry()
	simAdapter := NewSimulatorAdapter(0, 0)
	if err := registry.Register(NewSimulatorDriver(simAdapter)); err != nil {
		t.Fatalf("注册内置模拟器驱动失败: %v", err)
	}
	if err := registry.Register(NewSimulatorDriver(NewSimulatorAdapter(0, 0))); !errors.Is(err, ErrDriverExists) {
		t.Fatalf("重复驱动名应返回 ErrDriverExists，实际 %v", err)
	}
	if err := registry.Register(nil); err == nil {
		t.Fatal("注册 nil 驱动应报错")
	}
	if names := registry.Names(); len(names) != 1 || names[0] != "simulator" {
		t.Fatalf("驱动名列表不对: %v", names)
	}
	if driver, ok := registry.Get("simulator"); !ok || driver.Name() != "simulator" {
		t.Fatalf("应能按名字取回模拟器驱动: %v %v", driver, ok)
	}
	if _, ok := registry.Get("nope"); ok {
		t.Fatal("未注册的驱动名不应存在")
	}
	if err := registry.Close(); err != nil {
		t.Fatalf("关闭注册表失败: %v", err)
	}
	if _, ok := registry.Get("simulator"); ok {
		t.Fatal("关闭后注册表应为空")
	}
}

func TestMultiAdapterRoutesByDriver(t *testing.T) {
	simAdapter := NewSimulatorAdapter(0, 0)
	registry := NewRegistry()
	if err := registry.Register(NewSimulatorDriver(simAdapter)); err != nil {
		t.Fatalf("注册模拟器驱动失败: %v", err)
	}
	multi := NewMultiAdapter(registry)

	value, err := multi.Dispatch(context.Background(), Command{
		RequestID: uuid.New(), ItemID: uuid.New(), Driver: "simulator",
		CapabilityKey: "on", Value: true,
	})
	if err != nil || value != true {
		t.Fatalf("simulator 驱动应正常下发，实际 value=%v err=%v", value, err)
	}

	// 未配置 driver 不能静默回落到模拟器，否则会把不存在的设备报成成功。
	if _, err := multi.Dispatch(context.Background(), Command{
		RequestID: uuid.New(), ItemID: uuid.New(),
		CapabilityKey: "brightness", Value: float64(40),
	}); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("空 driver 应返回 ErrUnavailable，实际 %v", err)
	}

	if _, err := multi.Dispatch(context.Background(), Command{
		RequestID: uuid.New(), ItemID: uuid.New(), Driver: "mijia-lan",
		CapabilityKey: "on", Value: true,
	}); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("未知驱动应返回 ErrUnavailable，实际 %v", err)
	}
}

func TestMultiAdapterReopensWhenBindingChanges(t *testing.T) {
	driver := &recordingDriver{name: "fake"}
	registry := NewRegistry()
	if err := registry.Register(driver); err != nil {
		t.Fatalf("注册 fake 驱动失败: %v", err)
	}
	multi := NewMultiAdapter(registry)
	itemID := uuid.New()

	dispatch := func(binding Binding) {
		t.Helper()
		if _, err := multi.Dispatch(context.Background(), Command{
			RequestID: uuid.New(), ItemID: itemID, Driver: "fake",
			CapabilityKey: "on", Value: true, Binding: binding,
		}); err != nil {
			t.Fatalf("fake 驱动下发失败: %v", err)
		}
	}

	dispatch(Binding{"ip": "192.168.1.10"})
	dispatch(Binding{"ip": "192.168.1.10"})
	if opens := driver.openCount(); opens != 1 {
		t.Fatalf("同一绑定应复用 Adapter，Open 次数 %d", opens)
	}

	dispatch(Binding{"ip": "192.168.1.11"})
	if opens := driver.openCount(); opens != 2 {
		t.Fatalf("绑定变化应重新 Open，Open 次数 %d", opens)
	}
	if !driver.openedAt(0).isClosed() {
		t.Fatal("绑定变化后旧 Adapter 应被关闭")
	}
	if driver.openedAt(1).isClosed() {
		t.Fatal("新 Adapter 不应被关闭")
	}

	if err := multi.Close(); err != nil {
		t.Fatalf("关闭复合适配器失败: %v", err)
	}
	if !driver.openedAt(1).isClosed() {
		t.Fatal("Close 应关闭当前 Adapter")
	}
}

func TestMultiAdapterExposesTunableSimulator(t *testing.T) {
	simAdapter := NewSimulatorAdapter(0, 0)
	registry := NewRegistry()
	if err := registry.Register(NewSimulatorDriver(simAdapter)); err != nil {
		t.Fatalf("注册模拟器驱动失败: %v", err)
	}
	multi := NewMultiAdapter(registry)

	tunable, ok := AsTunableSimulator(multi)
	if !ok {
		t.Fatal("复合 Adapter 应透出模拟器调参能力")
	}
	updated := tunable.UpdateConfig(3*time.Millisecond, 1)
	if updated.DelayMs != 3 || updated.FailureRate != 1 {
		t.Fatalf("调参结果不对: %+v", updated)
	}

	_, err := multi.Dispatch(context.Background(), Command{
		RequestID: uuid.New(), ItemID: uuid.New(), Driver: "simulator",
		CapabilityKey: "on", Value: true,
	})
	if !errors.Is(err, ErrUnavailable) {
		t.Fatalf("调高失败率后应返回 ErrUnavailable，实际 %v", err)
	}
}

func TestSimulatorDriverProbe(t *testing.T) {
	driver := NewSimulatorDriver(NewSimulatorAdapter(0, 0))
	result, err := driver.Probe(context.Background(), Binding{"ip": "127.0.0.1"})
	if err != nil || !result.OK {
		t.Fatalf("模拟器探测应成功，实际 %+v %v", result, err)
	}
}

// TestMultiAdapterCloseWaitsForInFlightCommand 守住「绑定变化/关闭不能发生在
// 命令中途」：Close 必须等同一物品的 Dispatch 释放锁之后再关适配器。
func TestMultiAdapterCloseWaitsForInFlightCommand(t *testing.T) {
	adapter := &blockingAdapter{started: make(chan struct{}), release: make(chan struct{})}
	registry := NewRegistry()
	if err := registry.Register(&staticDriver{name: "blocking", adapter: adapter}); err != nil {
		t.Fatalf("注册 blocking 驱动失败: %v", err)
	}
	multi := NewMultiAdapter(registry)
	itemID := uuid.New()

	dispatchDone := make(chan error, 1)
	go func() {
		_, err := multi.Dispatch(context.Background(), Command{
			RequestID: uuid.New(), ItemID: itemID, Driver: "blocking",
			CapabilityKey: "on", Value: true,
		})
		dispatchDone <- err
	}()
	<-adapter.started

	closeDone := make(chan error, 1)
	go func() { closeDone <- multi.Close() }()

	select {
	case err := <-closeDone:
		t.Fatalf("命令在途时 Close 不应返回，实际 %v", err)
	case <-time.After(30 * time.Millisecond):
	}
	if adapter.isClosed() {
		t.Fatal("命令在途时适配器不应被关闭")
	}

	close(adapter.release)
	if err := <-dispatchDone; err != nil {
		t.Fatalf("在途命令应成功，实际 %v", err)
	}
	if err := <-closeDone; err != nil {
		t.Fatalf("关闭复合适配器失败: %v", err)
	}
	if !adapter.isClosed() {
		t.Fatal("命令结束后 Close 应关闭适配器")
	}

	if _, err := multi.Dispatch(context.Background(), Command{
		RequestID: uuid.New(), ItemID: itemID, Driver: "blocking", CapabilityKey: "on", Value: true,
	}); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("关闭后的 Dispatch 应返回 ErrUnavailable，实际 %v", err)
	}
}

// 驱动对同一物品返回同一个共享实例时，rebind 不能把马上要用的实例关掉。
func TestMultiAdapterRebindKeepsSharedAdapterOpen(t *testing.T) {
	shared := &recordingAdapter{}
	registry := NewRegistry()
	if err := registry.Register(&staticDriver{name: "shared", adapter: shared}); err != nil {
		t.Fatalf("注册 shared 驱动失败: %v", err)
	}
	multi := NewMultiAdapter(registry)
	itemID := uuid.New()

	for _, ip := range []string{"192.168.1.10", "192.168.1.11"} {
		if _, err := multi.Dispatch(context.Background(), Command{
			RequestID: uuid.New(), ItemID: itemID, Driver: "shared",
			CapabilityKey: "on", Value: true, Binding: Binding{"ip": ip},
		}); err != nil {
			t.Fatalf("shared 驱动下发失败: %v", err)
		}
	}
	if count := shared.closeCount(); count != 0 {
		t.Fatalf("rebind 时同一共享实例不应被关闭，实际关闭 %d 次", count)
	}
	if err := multi.Close(); err != nil {
		t.Fatalf("关闭复合适配器失败: %v", err)
	}
	if count := shared.closeCount(); count != 1 {
		t.Fatalf("Close 时共享实例应恰好关闭一次，实际 %d", count)
	}
}

// rebind 时旧适配器的关闭错误不能丢，要在 Close 时一并返回。
func TestMultiAdapterRebindCloseErrorIsReportedAtClose(t *testing.T) {
	sentinel := errors.New("stale close boom")
	driver := &recordingDriver{name: "fake"}
	registry := NewRegistry()
	if err := registry.Register(driver); err != nil {
		t.Fatalf("注册 fake 驱动失败: %v", err)
	}
	multi := NewMultiAdapter(registry)
	itemID := uuid.New()

	dispatch := func(ip string) {
		t.Helper()
		if _, err := multi.Dispatch(context.Background(), Command{
			RequestID: uuid.New(), ItemID: itemID, Driver: "fake",
			CapabilityKey: "on", Value: true, Binding: Binding{"ip": ip},
		}); err != nil {
			t.Fatalf("fake 驱动下发失败: %v", err)
		}
	}
	dispatch("192.168.1.10")
	driver.openedAt(0).setCloseErr(sentinel)
	dispatch("192.168.1.11") // rebind 关闭第一个适配器，错误被暂存

	if err := multi.Close(); !errors.Is(err, sentinel) {
		t.Fatalf("rebind 的关闭错误应在 Close 时返回，实际 %v", err)
	}
}

func TestMultiAdapterCloseReturnsErrorsAndDeduplicatesSharedAdapter(t *testing.T) {
	sentinel := errors.New("close boom")
	shared := &recordingAdapter{closeErr: sentinel}
	registry := NewRegistry()
	if err := registry.Register(&staticDriver{name: "shared", adapter: shared}); err != nil {
		t.Fatalf("注册 shared 驱动失败: %v", err)
	}
	multi := NewMultiAdapter(registry)
	for i := 0; i < 2; i++ {
		if _, err := multi.Dispatch(context.Background(), Command{
			RequestID: uuid.New(), ItemID: uuid.New(), Driver: "shared", CapabilityKey: "on", Value: true,
		}); err != nil {
			t.Fatalf("shared 驱动下发失败: %v", err)
		}
	}

	if err := multi.Close(); !errors.Is(err, sentinel) {
		t.Fatalf("Close 应把适配器关闭错误返回给调用方，实际 %v", err)
	}
	if count := shared.closeCount(); count != 1 {
		t.Fatalf("共享适配器只应关闭一次，实际 %d", count)
	}
}

// recordingDriver / recordingAdapter 只观测生命周期，不模拟协议。
type recordingDriver struct {
	name string

	mu       sync.Mutex
	opened   []*recordingAdapter
	bindings []Binding
}

func (d *recordingDriver) Name() string { return d.name }

func (d *recordingDriver) Probe(context.Context, Binding) (ProbeResult, error) {
	return ProbeResult{OK: true}, nil
}

func (d *recordingDriver) Open(_ context.Context, binding Binding) (Adapter, error) {
	adapter := &recordingAdapter{}
	d.mu.Lock()
	defer d.mu.Unlock()
	d.opened = append(d.opened, adapter)
	d.bindings = append(d.bindings, binding)
	return adapter, nil
}

func (d *recordingDriver) Close() error { return nil }

func (d *recordingDriver) openCount() int {
	d.mu.Lock()
	defer d.mu.Unlock()
	return len(d.opened)
}

func (d *recordingDriver) openedAt(i int) *recordingAdapter {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.opened[i]
}

type recordingAdapter struct {
	mu       sync.Mutex
	closed   bool
	closes   int
	closeErr error
}

func (a *recordingAdapter) Dispatch(_ context.Context, command Command) (any, error) {
	return command.Value, nil
}

func (a *recordingAdapter) Close() error {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.closed = true
	a.closes++
	return a.closeErr
}

func (a *recordingAdapter) isClosed() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.closed
}

func (a *recordingAdapter) closeCount() int {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.closes
}

func (a *recordingAdapter) setCloseErr(err error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.closeErr = err
}

// staticDriver 对每次 Open 都返回同一个 Adapter，用来验证共享实例的生命周期。
type staticDriver struct {
	name    string
	adapter Adapter
}

func (d *staticDriver) Name() string { return d.name }

func (d *staticDriver) Probe(context.Context, Binding) (ProbeResult, error) {
	return ProbeResult{OK: true}, nil
}

func (d *staticDriver) Open(context.Context, Binding) (Adapter, error) { return d.adapter, nil }

func (d *staticDriver) Close() error { return nil }

// blockingAdapter 在 Dispatch 里等到测试放行，用来制造「命令在途」。
type blockingAdapter struct {
	started chan struct{}
	release chan struct{}
	once    sync.Once

	mu     sync.Mutex
	closed bool
}

func (a *blockingAdapter) Dispatch(_ context.Context, command Command) (any, error) {
	a.once.Do(func() { close(a.started) })
	<-a.release
	return command.Value, nil
}

func (a *blockingAdapter) Close() error {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.closed = true
	return nil
}

func (a *blockingAdapter) isClosed() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.closed
}
