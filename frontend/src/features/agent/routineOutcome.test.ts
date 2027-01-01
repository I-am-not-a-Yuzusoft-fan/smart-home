import { describe, expect, it } from 'vitest'
import { blockedSummary, recoveryFor, problemText } from './routineOutcome'
import { nextReceiptCheck } from './useRoutineRefresh'
import type { AgentItem, Dashboard, Routine } from './client'

const day = '2027-01-01'
const t = (minute: string) => day + 'T12:' + minute + ':00+08:00'
const item: AgentItem = {
  kind: 'device',
  typeName: '台灯',
  roomHash: 'living',
  x: 0,
  y: 0,
  due: false,
  done: false,
  lamp: true,
  memo: { note: '', minute: null, target: null, muted: false },
  id: 'desk',
  status: 'normal',
  room: '客厅',
  name: '米家智能台灯',
  typeKey: 'mijia_desk_lamp',
  schedulable: true,
  on: false,
  updated: t('28'),
}
const target = { name: item.name, room: item.room, type: item.typeKey }
const r: Routine & { access: string } = {
  id: 'open',
  zone: 'Asia/Shanghai',
  title: '阅读',
  start: day,
  repeat: 'once',
  date: day,
  access: 'rev',
  physical: true,
  actions: [
    { itemId: item.id, minute: 750, on: true },
    { itemId: item.id, minute: 755, on: false },
  ],
  targets: [target, target],
  paused: false,
  completed: 0,
  lastSlot: 750,
  lastDate: day,
  status: 'blocked',
  block: { code: 'manual_yield', until: t('58'), retryBefore: t('35') },
}
const data: Dashboard = {
  revision: 3,
  tools: {
    enabled: true,
    inventory: true,
    control: true,
    physical: true,
    schedule: true,
    dot: true,
    memory: false,
    learn: false,
    reminders: false,
    lights: false,
    trace: false,
    import: false,
  },
  zone: r.zone,
  now: t('31'),
  items: [item],
  routines: [r],
}

describe('让位确认与任务唤醒', () => {
  it('只展示具体失败步骤，避免超时后开灯或代替确认下一步', () => {
    const offer = recoveryFor(r, data, 'rev')
    expect(offer?.ref).toEqual({ id: r.id, date: day, step: 0 })
    expect(offer?.after).toContain('12:35')
    expect(offer?.setting).toEqual({ on: true })
    expect(offer?.physical).toBe(true)
    expect(blockedSummary(r)).toContain('手动')
    expect(problemText({ ...r, block: undefined })).not.toContain('手动')
    expect(recoveryFor(r, { ...data, now: t('35') }, 'rev')).toBeUndefined()
    expect(recoveryFor(r, data, 'other')).toBeUndefined()
    for (const key of ['enabled', 'dot', 'inventory', 'control', 'physical', 'schedule']) {
      expect(recoveryFor(r, { ...data, tools: { ...data.tools, [key]: false } }, 'rev')).toBeUndefined()
    }
    for (const change of [
      { room: '书房' },
      { on: true },
      { updated: null },
      { id: 'new' },
      { status: 'offline' },
      { schedulable: false },
    ]) {
      expect(recoveryFor(r, { ...data, items: [{ ...data.items[0], ...change }] }, 'rev')).toBeUndefined()
    }
    for (const change of [
      { physical: false },
      { paused: true },
      { status: 'ok' as const },
      { completed: 1 },
      { lastSlot: 752 },
      { block: undefined },
      { block: { code: 'manual_protected' as const } },
    ]) {
      expect(recoveryFor({ ...r, ...change }, data, 'rev')).toBeUndefined()
    }
  })
  it('原计划到点查询，错过窗口不轮询，等待人工核对时只在截止点刷新', () => {
    const plan = {
      ...data,
      now: t('29'),
      routines: [{ ...r, block: undefined, status: undefined, lastDate: undefined, lastSlot: -1 }],
    }
    expect(nextReceiptCheck(plan)).toBe(61500)
    expect(nextReceiptCheck(plan, 60500)).toBe(4500)
    expect(nextReceiptCheck(plan, 180000)).toBeUndefined()
    expect(nextReceiptCheck(data)).toBe(240200)
    expect(nextReceiptCheck({ ...data, now: t('35') })).toBeUndefined()
    expect(nextReceiptCheck({ ...plan, routines: [{ ...r, paused: true }] })).toBeUndefined()
    expect(nextReceiptCheck({ ...plan, tools: { ...data.tools, dot: false } })).toBeUndefined()
  })
})
