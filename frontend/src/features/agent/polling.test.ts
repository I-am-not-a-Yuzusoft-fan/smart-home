import { describe, expect, it } from 'vitest'
import type { Dashboard, Tick } from './client.ts'
import { dashboardSync, newestTick } from './polling.ts'

const data: Dashboard = {
  revision: 7, items: [], zone: 'Asia/Shanghai', now: '2026-12-30T10:00:00Z',
  tools: { enabled: true, inventory: true, memory: true, reminders: true, learn: false, lights: false, trace: false, import: false, dot: false, control: false, physical: false },
}
const tick: Tick = { poll: true, due: 1, revision: 7 }

describe('Agent 提醒刷新', () => {
  it('同一次计数变化只补读一次，失败恢复空闲后不会立即重试', () => {
    expect(dashboardSync(data, tick)).toBe('refresh')
    expect(dashboardSync(data, tick, tick)).toBe('keep')
    const nextPoll = newestTick(tick, { ...tick })
    expect(dashboardSync(data, nextPoll, tick)).toBe('refresh')
  })

  it('先到的新授权版本不会被旧清单或旧轮询覆盖', () => {
    const changed = { poll: false, due: 0, revision: 8 }
    expect(newestTick(undefined, tick)).toBe(tick)
    expect(newestTick(tick, changed)).toBe(changed)
    expect(newestTick(changed, tick)).toBe(changed)
    expect(dashboardSync(data, changed, tick)).toBe('invalidate')
    expect(dashboardSync(data, changed, changed)).toBe('invalidate')
  })

  it('未打开、数量一致或收到更旧的计数都不触发补读', () => {
    expect(dashboardSync(undefined, tick)).toBe('keep')
    expect(dashboardSync(data, undefined)).toBe('keep')
    expect(dashboardSync(data, { ...tick, due: 0 })).toBe('keep')
    expect(dashboardSync(data, { ...tick, revision: 6 })).toBe('keep')
  })
})
