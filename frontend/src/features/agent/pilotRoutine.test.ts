import { describe, expect, it } from 'vitest'
import type { Dashboard, Routine, RoutineDraft } from './client'
import { localRoutine, refineRoutine } from './routines'
import { checkRevision, revisionNote, routineEdit } from './routineThread'

const data = {
  now: '2026-04-07T16:00:00+08:00',
  zone: 'Asia/Shanghai',
  items: [
    ['hall', '玄关', '玄关灯', 'light_strip'],
    ['desk', '书房', '阅读灯', 'desk_lamp'],
    ['curtain', '客厅', '窗帘', 'curtain'],
    ['fan', '书房', '风扇', 'fan'],
  ].map(([id, room, name, typeKey]) => ({ id, room, name, typeKey, typeName: name, schedulable: true })),
} as Dashboard
const hall = { itemId: 'hall', on: true, minute: 1140 }
const desk = { itemId: 'desk', on: true, minute: 1170 }
const curtain = { itemId: 'curtain', on: false, minute: 1200 }
const fan = { itemId: 'fan', on: true, minute: 1260 }
const evening = { id: 'receipt-1', title: '晚间照明', repeat: 'daily', actions: [hall, desk, curtain] } as Routine

// Simulate only the public receipt and dashboard. No live preview, publication or control.
function followUp(text: string, prior = evening) {
  const current = { ...data, routines: [prior] }
  const selected = routineEdit(text, current, prior.id)
  expect(selected).toMatchObject({ id: prior.id })
  return refineRoutine(prior, revisionNote(text, prior), current)
}

describe('Dot 发布后的日常追问', () => {
  it('改动步骤导致顺序改变，下次删除按新回执上展示的步骤编号', () => {
    const initial = localRoutine('每天晚上七点打开玄关灯，七点半打开书房阅读灯，八点拉上客厅窗帘', data)
    expect(initial).toMatchObject({ repeat: 'daily', actions: evening.actions })
    const changed = followUp('把刚才那个任务的第二步改到晚上九点') as RoutineDraft
    const late = { ...desk, minute: 1260 }
    expect(changed.actions).toEqual([hall, curtain, late])
    const next = { ...evening, ...changed, id: 'receipt-2' }
    expect(followUp('删掉刚才任务的第 2 步', next)).toMatchObject({ actions: [hall, late] })
    expect(evening.actions).toEqual([hall, desk, curtain])
  })

  it('校验实际删除的步骤，并防止无效序号删除首步', () => {
    const text = '把刚才那个任务的第二步删除'
    const right = { ...evening, actions: [hall, curtain] }
    expect(checkRevision(text, data, right, evening)).toBeUndefined()
    expect(checkRevision(text, data, { ...evening, actions: [desk, curtain] }, evening)).toBeTruthy()
    expect(checkRevision('删除刚才任务的第五步', data, right, evening)).toBeTruthy()
    expect(checkRevision('删除刚才任务的书房风扇', data, right, evening)).toBeTruthy()
    expect(
      checkRevision(
        '把第五步改到晚上九点',
        data,
        {
          ...evening,
          actions: [hall, desk, { ...curtain, minute: 1260 }],
        },
        evening,
      ),
    ).toBeTruthy()
  })

  it('点名追加设备沿用原任务，不能单独新建、替换旧步骤或附加未点名的动作', () => {
    const text = '在刚才的任务里再加一步，晚上九点打开书房风扇'
    const updated = { ...evening, actions: [...evening.actions, fan] }
    expect(followUp(text)).toMatchObject({ repeat: 'daily', actions: updated.actions })
    expect(checkRevision(text, data, updated, evening)).toBeUndefined()
    for (const actions of [[fan], [hall, desk, fan], [...updated.actions, { ...desk, minute: 1300 }]])
      expect(checkRevision(text, data, { ...updated, actions }, evening)).toBeTruthy()
    expect(routineEdit(text, { ...data, routines: [evening] }, 'expired')).toMatch(/哪条|定时任务/)
    expect(checkRevision('在刚才的任务里再加一步，晚上七点打开玄关灯', data, updated, evening)).toBeTruthy()
  })

  it.each(['先暂停刚才的任务', '把刚才那个定时任务停一下', '删除刚才的任务'])(
    '整条已发布任务的状态变更要走任务管理，不能拟成开关或新任务 · %s',
    (text) => {
      expect(routineEdit(text, { ...data, routines: [evening] }, evening.id)).toMatch(/场景|定时任务/)
      expect(checkRevision(text, data, evening)).toBeTruthy()
      expect(typeof localRoutine(text, data)).not.toBe('object')
    },
  )

  it('明确重新建一条时，旧回执不能把新安排变成追加步骤', () => {
    const text = '重新来一个每天晚上九点打开书房风扇的任务'
    expect(routineEdit(text, { ...data, routines: [evening] }, evening.id)).toBeUndefined()
    expect(localRoutine(text, data)).toMatchObject({ repeat: 'daily', actions: [fan] })
  })

  it('物品操作和停止设备不等于删除步骤或暂停任务', () => {
    expect(routineEdit('删除这个台灯', { ...data, routines: [evening] }, evening.id)).toBeUndefined()
    expect(localRoutine('帮我设置一个每天晚上九点停止书房风扇的任务', data)).toMatchObject({
      repeat: 'daily',
      actions: [{ ...fan, on: false }],
    })
  })
})
