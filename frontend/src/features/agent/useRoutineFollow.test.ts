import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { currentDeviceFocus, followHistory, historicalFollow, readFactSnapshot, watchReceipt } from './useRoutineFollow'
import { factRequest, readDotFact } from './dotFacts'
import type { Dashboard } from './client'

const saved = {
  id: 'r',
  title: '关灯',
  zone: 'Asia/Shanghai',
  start: '2026-12-31',
  date: '2026-12-31',
  repeat: 'once',
  completed: 0,
  lastSlot: -1,
  paused: false,
  actions: [{ itemId: 'l', minute: 1390, on: false }],
  targets: [{ room: '客厅', name: '主灯', type: 'lamp' }],
}
const initial = {
  now: '2026-12-31T23:09:50+08:00',
  revision: 8,
  zone: saved.zone,
  tools: { enabled: true, dot: true, inventory: true, schedule: true, control: false, reminders: false },
  items: [{ id: 'l', room: '客厅', name: '主灯', kind: 'device', status: 'normal', typeKey: 'lamp', typeName: '灯' }],
  routines: [saved],
} as Dashboard
const result: Dashboard = {
  ...initial,
  now: '2026-12-31T23:10:05+08:00',
  routines: [{ ...initial.routines![0], lastDate: saved.date, lastSlot: 1390, status: 'ok', completed: 1 }],
}
const target = readDotFact(factRequest('关灯之后告诉我')!, initial, saved.id).follow!
function listener(visible = () => true) {
  const signal = new AbortController()
  const finish = vi.fn()
  const dashboard = vi.fn<() => Promise<Dashboard>>()
  const stop = watchReceipt({ dashboard }, initial, target, signal.signal, finish, visible)
  return { signal, finish, dashboard, stop }
}

describe('前台临时跟进只读单次回执', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('只有本窗口刚追加的那一条受信读数携带焦点，同文重放、换话题或恢复后失效', () => {
    const entry = { text: '客厅主灯最近一次读数为开启', privateRevision: 8 }
    const device = initial.items[0]
    const cursor = { entry, device }
    expect(currentDeviceFocus(entry, cursor)).toBe(device)
    expect(currentDeviceFocus({ ...entry }, cursor)).toBeUndefined()
    expect(currentDeviceFocus({ text: '换个话题' }, cursor)).toBeUndefined()
    expect(currentDeviceFocus(entry)).toBeUndefined()
  })

  it('临时跟进状态不会作为当前事实写入或恢复到外发历史', () => {
    const legacy = '用户 关灯后通知我\n助手 本窗口正在跟进这次任务回执，未更改任务。'
    expect(historicalFollow).not.toContain('正在跟进')
    expect(followHistory(legacy)).toBe('用户 关灯后通知我\n助手 ' + historicalFollow)
    expect(followHistory('用户 你正在跟进吗？\n助手 这是本地窗口的状态。')).toContain('用户 你正在跟进吗？')
  })

  it('追问亮度仅对紧邻查询的授权设备调用 insights，读数返回后复核最新身份', async () => {
    const bedroom = { ...initial.items[0], id: 'bedroom', room: '卧室' }
    const data = { ...initial, items: [...initial.items, bedroom] }
    const request = factRequest('它亮度多少')!
    const readings = [{ key: 'brightness', value: 64, at: data.now, source: 'device' }]
    const client = { dashboard: vi.fn().mockResolvedValue(data), insights: vi.fn().mockResolvedValue({ readings }) }
    const fresh = await readFactSnapshot(client, data, request, bedroom, () => false)
    expect(client.insights).toHaveBeenCalledExactlyOnceWith(bedroom.id)
    expect(client.dashboard).toHaveBeenCalledTimes(1)
    expect(fresh?.readings).toEqual(readings)
    await readFactSnapshot(client, data, request, undefined, () => false)
    await readFactSnapshot(
      client,
      { ...data, tools: { ...data.tools, inventory: false } },
      request,
      bedroom,
      () => false,
    )
    await readFactSnapshot(client, data, request, { ...bedroom, name: '之前的名字' }, () => false)
    expect(client.insights).toHaveBeenCalledTimes(1)
  })

  it('停止或切换用户后丢弃迟到的数值，不再发起授权核对', async () => {
    let stale = false
    const client = {
      dashboard: vi.fn(),
      insights: vi.fn().mockImplementation(async () => {
        stale = true
        return { readings: [{ key: 'brightness', value: 22, at: initial.now, source: 'device' }] }
      }),
    }
    const snapshot = await readFactSnapshot(client, initial, factRequest('亮度呢')!, initial.items[0], () => stale)
    expect(snapshot).toBeUndefined()
    expect(client.dashboard).not.toHaveBeenCalled()
  })

  it('读取期间撤销工具、变更住宅时区或设备名称，丢弃原始读数', async () => {
    for (const fresh of [
      { ...initial, revision: initial.revision + 1 },
      { ...initial, zone: 'UTC' },
      { ...initial, tools: { ...initial.tools, inventory: false } },
      { ...initial, tools: { ...initial.tools, dot: false } },
      { ...initial, items: [{ ...initial.items[0], name: '新名称' }] },
      { ...initial, items: [{ ...initial.items[0], status: 'offline' }] },
    ]) {
      const client = {
        dashboard: vi.fn().mockResolvedValue(fresh),
        insights: vi
          .fn()
          .mockResolvedValue({ readings: [{ key: 'brightness', value: 22, at: initial.now, source: 'device' }] }),
      }
      const snapshot = await readFactSnapshot(
        client,
        initial,
        factRequest('它的亮度呢')!,
        initial.items[0],
        () => false,
      )
      expect(client.insights).toHaveBeenCalledTimes(1)
      expect(snapshot?.readings).toBeUndefined()
    }
  })

  it('同一窗口再次可见才读取，成功以后不轮询、不重复播报', async () => {
    let visible = false
    const watch = listener(() => visible)
    watch.dashboard.mockResolvedValueOnce(initial).mockResolvedValue(result)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(watch.dashboard).not.toHaveBeenCalled()
    visible = true
    await vi.advanceTimersByTimeAsync(60_000)
    expect(watch.finish).toHaveBeenCalledTimes(1)
    expect(watch.finish).toHaveBeenCalledWith(expect.stringContaining('成功'))
    expect(watch.dashboard).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('住宅时间午夜前十秒订阅下一分钟的任务，跨日也按临近时刻查询', async () => {
    const midnight = {
      ...initial.routines![0],
      date: '2027-01-01',
      start: '2027-01-01',
      actions: [{ itemId: 'l', minute: 0, on: false }],
    }
    const before = { ...initial, now: '2026-12-31T15:59:50Z', routines: [midnight] }
    const at = {
      ...before,
      now: '2026-12-31T16:00:00Z',
      routines: [{ ...midnight, lastSlot: 0, lastDate: midnight.date, status: 'ok' as const, completed: 1 }],
    }
    const next = readDotFact(factRequest('关灯后告诉我')!, before, saved.id).follow!
    const dashboard = vi.fn().mockResolvedValueOnce(before).mockResolvedValue(at)
    const finish = vi.fn()
    watchReceipt({ dashboard }, before, next, new AbortController().signal, finish, () => true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(finish).toHaveBeenCalledWith(expect.stringMatching(/00:00.*成功/))
    expect(vi.getTimerCount()).toBe(0)
  })

  it('等待期间切到别的标签，迟到的回复等重新可见后再核实', async () => {
    let visible = true
    const watch = listener(() => visible)
    let answer!: (data: Dashboard) => void
    watch.dashboard
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            answer = resolve
          }),
      )
      .mockResolvedValue(result)
    await vi.advanceTimersByTimeAsync(5000)
    visible = false
    answer(result)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(watch.finish).not.toHaveBeenCalled()
    expect(watch.dashboard).toHaveBeenCalledTimes(1)
    visible = true
    await vi.advanceTimersByTimeAsync(5000)
    expect(watch.finish).toHaveBeenCalledWith(expect.stringContaining('成功'))
    expect(watch.dashboard).toHaveBeenCalledTimes(2)
  })

  it.each(['主动停止或清空', '切换账户或家庭'])('%s 后仍在路上的回执不可展示', async (reason) => {
    const watch = listener()
    let answer!: (data: Dashboard) => void
    watch.dashboard.mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve
        }),
    )
    await vi.advanceTimersByTimeAsync(60_000)
    expect(watch.dashboard).toHaveBeenCalledTimes(1)
    if (reason === '主动停止或清空') watch.stop()
    else watch.signal.abort()
    answer(result)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(watch.finish).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('最新授权变化时静默结束，不能复用旧结果', async () => {
    const watch = listener()
    watch.dashboard.mockResolvedValue({ ...result, revision: 9 })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(watch.finish).toHaveBeenCalledWith(undefined)
    expect(watch.dashboard).toHaveBeenCalledTimes(1)
  })

  it.each([401, 403, 409])('授权校验失败 %i 时不重试、不显示回执', async (status) => {
    const watch = listener()
    watch.dashboard.mockRejectedValueOnce({ status }).mockResolvedValue(result)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(watch.finish).toHaveBeenCalledWith(undefined)
    expect(watch.dashboard).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('任务暂停或执行失败时结束，不能用之后的新结果改口', async () => {
    for (const stopped of [
      { ...initial.routines![0], paused: true },
      { ...result.routines![0], status: 'blocked' as const, completed: 0 },
    ]) {
      const watch = listener()
      watch.dashboard.mockResolvedValueOnce({ ...result, routines: [stopped] }).mockResolvedValue(result)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(watch.finish).toHaveBeenCalledWith(expect.stringMatching(/暂停|受阻/))
      expect(watch.dashboard).toHaveBeenCalledTimes(1)
    }
  })

  it('事后暂停保留已完成步骤的回执，同时说明当前任务状态', async () => {
    const watch = listener()
    watch.dashboard.mockResolvedValue({ ...result, routines: [{ ...result.routines![0], paused: true }] })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(watch.finish).toHaveBeenCalledWith(expect.stringMatching(/成功.*暂停/))
  })

  it('短暂离线后可以补查，持续失败只说明无法核实', async () => {
    const recovered = listener()
    recovered.dashboard.mockRejectedValueOnce(new Error()).mockResolvedValue(result)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(recovered.finish).toHaveBeenCalledWith(expect.stringContaining('成功'))
    const offline = listener()
    offline.dashboard.mockRejectedValue(new Error())
    await vi.advanceTimersByTimeAsync(60_000)
    expect(offline.finish).toHaveBeenCalledTimes(1)
    expect(offline.finish).toHaveBeenCalledWith(expect.stringContaining('无法核对'))
    expect(vi.getTimerCount()).toBe(0)
  })
})
