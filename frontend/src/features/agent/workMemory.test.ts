import { describe, it, expect } from 'vitest'
import type { Scene } from './sceneReferences'
import type { WorkFocus } from './workMemory'
import { canContinueControl, describePlace, decodeFocus, endControlFocus, liveFocus, markObserved } from './workMemory'
import { workForTurn, groundCanvasEdit, carryProposal, acceptProposal } from './spatialIntent'

const scene: Scene = {
  selectedId: 'ceiling',
  rooms: [
    { name: '书房', hash: 'study' },
    { name: '客厅', hash: 'living' },
  ],
  items: [
    { id: 'ceiling', name: '主灯', typeKey: 'ceiling_light', room: '客厅', rotation: 0 },
    { id: 'stand', name: '学习桌', typeName: '书桌', typeKey: 'desk', room: '书房', rotation: 180 },
    { id: 'lamp', name: '书房台灯', typeKey: 'desk_lamp', room: '书房', rotation: 0, supportedBy: 'stand' },
    { id: 'second', name: '茶几', typeKey: 'table', room: '客厅', rotation: 30 },
    { id: 'other', name: '米家智能台灯', typeKey: 'mijia_desk_lamp', room: '客厅', rotation: 0 },
  ],
}
const onFloor: Scene = {
  ...scene,
  items: scene.items.map((i) => ({ ...i, supportedBy: undefined })),
  selectedId: 'lamp',
}
const goal: WorkFocus = {
  id: 'lamp',
  selection: 'lamp',
  place: { anchorId: 'stand', surface: 'floor', relation: 'left', phase: 'applied' },
}
const blocked: WorkFocus = { ...goal, selection: 'ceiling', place: { ...goal.place!, phase: 'blocked' } }
const propose = (s: Scene, text: string, m: WorkFocus) => {
  const work = workForTurn(s, text, m)
  return groundCanvasEdit(s, text, { op: 'moveItem', item: 5, near: 1, relation: 'beside' }, work?.id, [], work)
}

describe('工作记忆与当前画布对齐', () => {
  it('关闭对话或重获模型授权时保留布局关系，短时设备焦点不能恢复', () => {
    const live = liveFocus(goal)
    expect(canContinueControl(live)).toBe(true)
    for (const prior of [endControlFocus(live), decodeFocus(live)]) {
      expect(canContinueControl(prior)).toBe(false)
      expect(prior?.controlAt).toBeUndefined()
      expect(propose(onFloor, '换到书桌右边', prior!)).toMatchObject({
        item: 3,
        near: 2,
        relation: 'right',
        onFloor: true,
      })
    }
  })

  it('只保存描述性信息，既不存序号也不恢复写权限', () => {
    expect(
      decodeFocus({ ...goal, propose: { token: 'x' }, place: { ...goal.place, edit: 'delete', anchor: 4 } }),
    ).toEqual({ ...goal, controlEnded: true })
    expect(decodeFocus({ id: 'lamp', place: { phase: 'approved', anchorId: 'stand' } })).toEqual({
      id: 'lamp',
      controlEnded: true,
    })
    expect(decodeFocus({ id: 'a'.repeat(129) })).toBeUndefined()
    expect(decodeFocus({ id: 'lamp', place: { phase: 'applied', anchorId: 'lamp', relation: 'left' } })).toEqual({
      id: 'lamp',
      controlEnded: true,
    })
  })
  it('重新排序后按 ID 解析；删除参照物或撤销落地后不再声称已经执行', () => {
    expect(describePlace({ ...onFloor, items: [...onFloor.items].reverse() }, goal)).toMatchObject({
      anchor: 4,
      phase: 'applied',
    })
    expect(describePlace({ ...onFloor, items: onFloor.items.filter((i) => i.id !== 'stand') }, goal)).toBeUndefined()
    expect(describePlace(scene, goal)).toBeUndefined()
    expect(describePlace(scene, blocked)).toMatchObject({ anchor: 2, surface: 'floor' })
  })
  it('不能把不存在的主体换成模型提供的另一个序号', () => {
    const removed = { ...scene, items: scene.items.filter((i) => i.id !== 'lamp') }
    expect(() => propose(removed, '把它放到书桌右侧', blocked)).toThrow(/物品|件/)
  })
  it('改口只换方向，仍然记得参照物和地面', () => {
    expect(propose(scene, '那就换到右侧吧', blocked)).toMatchObject({
      item: 3,
      near: 2,
      relation: 'right',
      onFloor: true,
    })
    expect(propose(onFloor, '换到书桌右边', goal)).toMatchObject({ item: 3, near: 2, relation: 'right', onFloor: true })
    expect(propose(scene, '换到右侧的地板上', blocked)).toMatchObject({
      item: 3,
      near: 2,
      relation: 'right',
      onFloor: true,
    })
  })
  it.each(['把它放回原来的桌上', '挪回这张桌子上', '还是放回桌面吧'])('桌子有多张时指回同一个参照物 %s', (text) => {
    expect(propose(onFloor, text, goal)).toEqual({ op: 'moveItem', item: 3, onto: 2 })
    expect(describePlace(onFloor, workForTurn(onFloor, text, goal))).toMatchObject({
      anchor: 2,
      phase: 'requested',
      surface: 'tabletop',
    })
  })
  it('明确新参照物取代旧目标，不能把落地条件错误继承到桌面', () => {
    expect(propose(onFloor, '那把它放到茶几上', goal)).toEqual({ op: 'moveItem', item: 3, onto: 4 })
  })
  it('摆放落点不需要依赖桌子，已经在地面的物品可以在本房间内定位', () => {
    expect(propose(onFloor, '把书房台灯放在地上', { id: 'lamp', selection: 'lamp' })).toMatchObject({
      item: 3,
      onFloor: true,
      roomIndex: 1,
    })
  })
  it('澄清、换选择和取消都不继承上次写入权限', () => {
    expect(workForTurn(scene, '说了是书房台灯', blocked)).toMatchObject({ id: 'lamp', place: { phase: 'blocked' } })
    expect(workForTurn(scene, '先别动', blocked)).toBeUndefined()
    expect(workForTurn({ ...scene, selectedId: 'other' }, '再往左一点', blocked)).toEqual({
      id: 'other',
      selection: 'other',
    })
  })
  it('用户要求移动桌上的物品，模型复述同一对象、桌子和落点后可单独确认', () => {
    const ask = '把书桌上的台灯放在左边的地板上'
    const proposal = carryProposal(
      scene,
      ask,
      '将书房台灯放到书桌左侧的地板上，确认吗？',
      'lamp',
      () => true,
      'current',
    )
    expect(acceptProposal(proposal, '对', scene, 'current')?.edit).toMatchObject({ item: 3, near: 2, onFloor: true })
    expect(acceptProposal(proposal, '对', scene, 'other')).toBeUndefined()
    expect(
      carryProposal(scene, ask, '将书房台灯放到茶几左侧的地板上，确认吗？', 'lamp', () => true, 'current'),
    ).toBeUndefined()
    expect(carryProposal(scene, ask, '将书房台灯放到书桌左侧，确认吗？', 'lamp', () => true, 'current')).toBeUndefined()
  })
})

describe('用户命名、自指、换桌与手动改动', () => {
  it.each(['把这盏放到茶几上', '将那一盏挪到茶几上', '就把这一件移到茶几上'])(
    '量词指代沿用本轮已经确定的对象 %s',
    (q) => {
      expect(propose(onFloor, q, goal)).toEqual({ op: 'moveItem', item: 3, onto: 4 })
    },
  )
  it('另一张先排除原来的支撑，多于一张要问', () => {
    const ask = '把书桌上的台灯换到另一张桌子上'
    expect(propose(scene, ask, blocked)).toEqual({ op: 'moveItem', item: 3, onto: 4 })
    const extra = { ...scene, items: [...scene.items, { ...scene.items[3], id: 't3', name: '边桌' }] }
    expect(() => propose(extra, ask, blocked)).toThrow(/桌|位置|多/)
  })
  it.each(['左侧书桌', '地板旁写字台', '靠墙那张桌', '右上角工作台'])('名字里的空间词不覆盖真实落点 %s', (name) => {
    const s = { ...onFloor, items: onFloor.items.map((i) => (i.id === 'stand' ? { ...i, name } : i)) }
    expect(propose(s, '请把书房台灯放到' + name + '上', goal)).toEqual({ op: 'moveItem', item: 3, onto: 2 })
    expect(propose(s, '请把书房台灯放到' + name + '右侧的地上', goal)).toMatchObject({
      item: 3,
      near: 2,
      onFloor: true,
      relation: 'right',
    })
  })
  it('一次写入后，物品或参照物的实际坐标变化会使落点过期，不能因惯性再次跨房间', () => {
    const s = { ...onFloor, items: onFloor.items.map((i, k) => ({ ...i, x: k * 100, y: 200 })) }
    const applied = markObserved(s, goal, { x: 220, y: 200 })
    const latest = { ...s, items: s.items.map((i) => (i.id === 'lamp' ? { ...i, x: 220 } : i)) }
    const restored = decodeFocus(JSON.parse(JSON.stringify(applied)))
    expect(describePlace(latest, restored)).toMatchObject({ anchor: 2, phase: 'applied' })
    expect(describePlace(s, restored)).toBeUndefined()
    const dragged = { ...latest, items: latest.items.map((i) => (i.id === 'stand' ? { ...i, x: 400 } : i)) }
    expect(describePlace(dragged, restored)).toBeUndefined()
    expect(() => propose(s, '换到右边', restored!)).toThrow(/变|位置/)
    expect(propose(s, '放到书桌右边的地上', restored!)).toMatchObject({
      item: 3,
      near: 2,
      relation: 'right',
      onFloor: true,
    })
    expect(JSON.stringify(describePlace(latest, restored))).not.toMatch(/220|observed|rotation|anchorId/)
  })
})
