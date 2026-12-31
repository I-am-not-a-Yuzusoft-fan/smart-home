import { it, expect } from 'vitest'
import { localRoutine, refineRoutine, wantsRoutine } from './routines'
import type { Dashboard, RoutineDraft } from './client'
const data = {
  now: '2026-04-07T16:00:00+08:00',
  zone: 'Asia/Shanghai',
  items: [
    ['ceiling_light', '客厅主灯'],
    ['smart_window', '推窗器'],
    ['humidifier', '加湿器'],
    ['smart_plug', '微波炉'],
    ['lamp', '床头灯'],
  ].map(([typeKey, name], i) => ({
    id: String(i),
    typeKey,
    name,
    typeName: name,
    room: i === 4 ? '卧室' : '客厅',
    schedulable: i !== 3,
  })),
} as Dashboard
it('每天九点关灯包含灯具，排除插座等设备', () => {
  const d = localRoutine('帮我每天9:00关灯', data) as RoutineDraft
  expect(d.repeat).toBe('daily')
  expect(d.actions).toEqual([
    { itemId: '0', on: false, minute: 540 },
    { itemId: '4', on: false, minute: 540 },
  ])
  expect((localRoutine('每天9:00关闭卧室床头灯', data) as RoutineDraft).actions).toHaveLength(1)
})
it('五点回家按下午推定，拟定提前准备和到家步骤', () => {
  const d = localRoutine('帮我配置一套5回家流程', data) as RoutineDraft
  expect(d.actions.map((a) => [a.itemId, a.minute])).toEqual([
    ['2', 1015],
    ['0', 1020],
    ['1', 1020],
  ])
  const next = refineRoutine(d, '改到工作日下午六点，窗户先别开', data) as RoutineDraft
  expect(next.repeat).toBe('weekdays')
  expect(next.actions.map((a) => [a.itemId, a.minute])).toEqual([
    ['2', 1075],
    ['0', 1080],
  ])
  expect(d.actions).toHaveLength(3)
})
it('提醒和记忆不会发布定时控制', () => {
  expect(localRoutine('每天9点提醒我关灯', data)).toBeUndefined()
  expect(localRoutine('记住我每天九点关灯', data)).toBeUndefined()
  expect(typeof localRoutine('每天9:00关闭微波炉', data)).toBe('string')
  expect(typeof localRoutine('不要每天九点关灯', data)).toBe('string')
})
it('明天早晨按住宅日期执行一次', () => {
  const d = localRoutine('明早七点打开客厅主灯', data) as RoutineDraft
  expect(d.date).toBe('2026-04-08')
  expect(d.repeat).toBe('once')
  expect(d.actions[0].minute).toBe(420)
})
it('带时间的控制不会退成即时开关', () => {
  for (const text of ['17:00关灯', '九点打开风扇', '5 分钟后关灯', '今晚八点调低亮度', '15分钟后把加湿器关闭'])
    expect(wantsRoutine(text)).toBe(true)
  for (const text of ['打开客厅主灯', '每天九点提醒我关灯', '现在把台灯亮度调成65%', '灯光柔和一点', '把亮度调高一点'])
    expect(wantsRoutine(text)).toBe(false)
  expect((localRoutine('17:00关闭客厅主灯', data) as RoutineDraft).date).toBe('2026-04-07')
  const short = localRoutine('请帮我五分钟后关闭客厅主灯', data) as RoutineDraft
  expect(short.actions).toEqual([{ itemId: '0', minute: 965, on: false }])
  expect(short.repeat).toBe('once')
  expect(short.date).toBe('2026-04-07')
  const late = localRoutine('十小时后关灯', data) as RoutineDraft
  expect(late.date).toBe('2026-04-08')
  expect(late.actions[0].minute).toBe(120)
  expect(typeof localRoutine('0分钟后关灯', data)).toBe('string')
  expect(typeof localRoutine('明天9点把主灯亮度调成50%', data)).toBe('string')
})
it('不把无法表达的每周计划改成仅执行一次', () => {
  for (const prompt of ['每周一九点关灯', '星期二开灯', '每周三下午六点打开推窗器', '每星期四八点关灯']) {
    expect(wantsRoutine(prompt)).toBe(true)
    expect(localRoutine(prompt, data)).toMatch(/每周/)
  }
  const d = localRoutine('每天9:00关灯', data) as RoutineDraft
  expect(refineRoutine(d, '改成每周五', data)).toMatch(/每周/)
  expect((localRoutine('周一到周五9点关灯', data) as RoutineDraft).repeat).toBe('weekdays')
  expect((localRoutine('每周末九点关灯', data) as RoutineDraft).repeat).toBe('weekends')
})
