import { describe, expect, it } from 'vitest'
import type { CanvasEdit } from './editorActions'
import { groundCanvasEdit, focusForTurn, carryProposal, acceptProposal } from './spatialIntent'
const items = [
  { id: 'ceiling', name: '客厅主灯', typeKey: 'ceiling_light', room: '客厅', rotation: 0 },
  { id: 'lamp', name: '书房台灯', typeKey: 'desk_lamp', room: '书房', rotation: 0 },
  { id: 'desk', name: '书房书桌', typeKey: 'desk', typeName: '书桌', room: '书房', rotation: 180 },
  { id: 'purifier', name: '空气净化器', typeKey: 'purifier', room: '书房', rotation: 0 },
  { id: 'mi', name: '米家智能台灯', typeKey: 'mijia_desk_lamp', room: '客厅', rotation: 0 },
  { id: 'bed', name: '书房床', typeKey: 'bed', room: '书房', rotation: 180 },
]
const rooms = [
  { name: '书房', hash: 'study' },
  { name: '阳台', hash: 'balcony' },
  { name: '客厅', hash: 'living' },
]
const scene = { items, rooms, selectedId: 'ceiling' }
const bind = (q: string, edit: CanvasEdit, focus?: string) => groundCanvasEdit(scene, q, edit, focus, [])
const guess: CanvasEdit = { op: 'moveItem', item: 4, dx: -500, dy: 500 }
describe('本轮物品、目的地与工作记忆', () => {
  it('把书桌当作参照物，指定桌侧与小幅位移分别处理', () => {
    expect(bind('把书房台灯移到书桌左侧', { op: 'moveItem', item: 2, onto: 3 })).toMatchObject({
      op: 'moveItem',
      item: 2,
      near: 3,
      relation: 'left',
    })
    expect(bind('再往左一点', { op: 'moveItem', item: 5, dx: -10, dy: 0 }, 'lamp')).toMatchObject({ item: 2, dx: -10 })
    expect(() => bind('再往左一点', { op: 'moveItem', item: 2, dx: 120 }, 'lamp')).toThrow()
  })
  it('损坏描述不变更开关，按真实房间放置', () => {
    for (const q of ['空气净化器坏了，转移到阳台', '书房的空气净化器坏了，转移到阳台']) {
      const r = bind(q, guess, 'mi')
      expect(r).toMatchObject({ op: 'moveItem', item: 4, roomIndex: 2 })
      expect(r.dx).toBeFalsy()
    }
    expect(() =>
      bind('净化器转移到阳台', { op: 'control', item: 4, capability: 'on', value: false }, 'purifier'),
    ).toThrow()
  })
  it('失败后保持焦点，补充方位不会换成上一盏灯', () => {
    const afterFailure = focusForTurn(scene, '那就转移到书桌旁边', { id: 'purifier', selection: 'ceiling' })
    expect(afterFailure).toBe('purifier')
    const wrong: CanvasEdit = { op: 'moveItem', item: 5, onto: 3 }
    expect(bind('那就转移到书桌旁边', wrong, afterFailure)).toMatchObject({
      op: 'moveItem',
      item: 4,
      near: 3,
      relation: 'beside',
    })
    expect(bind('空气净化器转移到书桌右侧靠墙摆放', guess, 'lamp')).toMatchObject({
      op: 'moveItem',
      item: 4,
      near: 3,
      relation: 'right',
      againstWall: true,
    })
    expect(bind('书桌右侧', wrong, 'purifier')).toMatchObject({ item: 4, near: 3, relation: 'right' })
    expect(bind('书桌右侧', wrong, 'purifier').onto).toBeUndefined()
  })
  it('新加家具、相对旋转、墙角，持续关联当前物品', () => {
    expect(bind('放张床到书房', { op: 'addItem', typeKey: 'bed', name: '书房床', x: 640, y: 400 })).toMatchObject({
      roomIndex: 1,
      op: 'addItem',
    })
    expect(bind('旋转180度', { op: 'updateItem', item: 3, rotation: 180 }, 'bed')).toMatchObject({
      item: 6,
      rotation: 0,
    })
    expect(bind('然后移动到右下角的墙壁', guess, 'bed')).toMatchObject({
      item: 6,
      relation: 'bottomRight',
      againstWall: true,
    })
  })
  it('用户的主动改选和点名优先，历史不能复活已删除的物品', () => {
    const memory = { id: 'purifier', selection: 'ceiling' }
    expect(focusForTurn(scene, '米家智能台灯往右挪一点', memory)).toBe('mi')
    expect(focusForTurn({ ...scene, selectedId: 'lamp' }, '再往左一点', memory)).toBe('lamp')
    expect(focusForTurn({ ...scene, items: items.slice(0, 3) }, '再往左一点', memory)).not.toBe('purifier')
    expect(focusForTurn(scene, '就用我选中的那个', memory)).toBe('ceiling')
  })
  it('允许语义推断，模型能给出没有词典条目的位置和物品', () => {
    expect(bind('让净化器去晒晒太阳，搁在外头更通风的那间', { op: 'moveItem', item: 4, roomIndex: 2 })).toMatchObject({
      item: 4,
      roomIndex: 2,
    })
    expect(
      bind('把它安置在写字那张桌子的右手边', { op: 'moveItem', item: 4, near: 3, relation: 'right' }, 'purifier'),
    ).toMatchObject({ item: 4, near: 3, relation: 'right' })
  })
  it('先说动作再说物品时，后出现的名字不应被认作锚点', () => {
    for (const q of ['移动空气净化器到阳台', '麻烦把空气净化器转移到阳台', '转移空气净化器至阳台']) {
      expect(focusForTurn(scene, q, { id: 'mi', selection: 'ceiling' })).toBe('purifier')
      expect(bind(q, { op: 'moveItem', item: 5, roomIndex: 3 }, 'mi')).toMatchObject({ item: 4, roomIndex: 2 })
    }
    expect(bind('挪动米家智能台灯到书桌上', guess, 'lamp')).toMatchObject({ item: 5, onto: 3 })
    expect(bind('移动空气净化器到书桌右侧', guess, 'lamp')).toMatchObject({ item: 4, near: 3, relation: 'right' })
    expect(bind('放在书桌旁边', guess, 'purifier')).toMatchObject({ item: 4, near: 3, relation: 'beside' })
  })
  it('相对微调不会被改成绝对坐标、跨房间或反向移动', () => {
    for (const e of [
      { op: 'updateItem', item: 2, x: 999, y: 200 },
      { op: 'moveItem', item: 2, roomIndex: 3 },
      { op: 'moveItem', item: 2, dx: 10 },
    ] as CanvasEdit[])
      expect(() => bind('再往左一点', e, 'lamp')).toThrow()
    expect(bind('再偏左一点', { op: 'moveItem', item: 5, dx: -10 }, 'lamp')).toMatchObject({ item: 2, dx: -10 })
  })
  it('仅复用回述了相同物品和位置的追问', () => {
    const q = '挪到右下角靠墙'
    for (const answer of [
      '要把书房床挪到客厅右下角靠墙吗？',
      '把书房床移到书房书桌右下角靠墙，确认吗？',
      '把书房床和米家智能台灯挪到右下角靠墙吗？',
      '要把书房床移到右下角靠墙，再删除客厅主灯吗？',
    ])
      expect(carryProposal(scene, q, answer, 'bed', () => true, 's')).toBeUndefined()
    expect(carryProposal(scene, q, '要把书房床移到书房右下角靠墙吗？', 'bed', () => true, 's')).toBeDefined()
  })
  it('不能把问句、取消、未来计划或明显缺失的对象变成操作', () => {
    for (const s of [
      '如果放到阳台呢',
      '我只是问问能不能移到阳台',
      '先别动',
      '今天先不挪',
      '明天把空气净化器移到阳台',
      '删除这张床吗',
      '对',
    ])
      expect(() => bind(s, guess, 'purifier')).toThrow()
  })
  it('“对”只承接上一条确定物品和位置的待续方案，失效或改选立即取消', () => {
    const q = '然后移动到右下角的墙壁'
    let current = true
    const offer = carryProposal(scene, q, '要把书房床移到书房右下角靠墙的位置吗？', 'bed', () => current, 'session')
    expect(acceptProposal(offer, '对', scene, 'session')).toMatchObject({ prompt: q, itemId: 'bed' })
    expect(acceptProposal(offer, '对', scene, 'other')).toBeUndefined()
    expect(acceptProposal(offer, '对', { ...scene, selectedId: 'lamp' }, 'session')).toBeUndefined()
    expect(acceptProposal(offer, '对了，我再问问', scene, 'session')).toBeUndefined()
    current = false
    expect(acceptProposal(offer, '对', scene, 'session')).toBeUndefined()
    for (const unsafe of [
      '删除书房床',
      '打开空气净化器',
      '把它搬到书桌旁边还是移动到阳台',
      '不要移动到右下角',
      '给我开灯',
    ])
      expect(carryProposal(scene, unsafe, '确认吗？', 'bed', () => true, 'session')).toBeUndefined()
  })
})
