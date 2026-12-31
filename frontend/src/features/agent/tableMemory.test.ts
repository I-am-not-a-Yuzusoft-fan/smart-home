import { describe, expect, it } from 'vitest'
import type { AssistantScope } from './AgentProvider'
import { workingScene, type CanvasEdit } from './editorActions'
import { focusForTurn, groundCanvasEdit } from './spatialIntent'

const scope = {
  selected: { id: 'ceiling' },
  items: [
    { id: 'ceiling', name: '客厅主灯', typeKey: 'ceiling_light', roomName: '客厅', x: 210, y: 80, rotation: 0 },
    { id: 'desk', name: '书房书桌', typeKey: 'desk', roomName: '书房', x: 530, y: 495, rotation: 180 },
    { id: 'lamp', name: '书房台灯', typeKey: 'desk_lamp', roomName: '书房', x: 505, y: 488, rotation: 0 },
    { id: 'mi', name: '米家智能台灯', typeKey: 'mijia_desk_lamp', roomName: '客厅', x: 120, y: 215, rotation: 0 },
    { id: 'table', name: '茶几', typeKey: 'table', roomName: '客厅', x: 115, y: 145, rotation: 0 },
  ],
  types: [
    { key: 'desk', name: '书桌', defaultWidth: 140, defaultDepth: 70, mount: 'floor' },
    { key: 'table', name: '茶几', defaultWidth: 90, defaultDepth: 50, mount: 'floor' },
    { key: 'desk_lamp', name: '智能台灯', defaultWidth: 24, defaultDepth: 24, mount: 'floor' },
    { key: 'mijia_desk_lamp', name: '米家智能台灯', defaultWidth: 24, defaultDepth: 24, mount: 'floor' },
  ],
  plan: {
    rooms: [
      { name: '书房', hash: 'study' },
      { name: '客厅', hash: 'living' },
    ],
  },
} as unknown as AssistantScope
const scene = workingScene(scope)
const stale: CanvasEdit = { op: 'moveItem', item: 2, near: 3, relation: 'left' }
const intention = '把书桌上的台灯放到左侧的地板上'
const followup = '书房里书桌左侧的地板'
const complaint = '你没有记忆吗，说了是书房台灯'

describe('桌上物品与落地位置', () => {
  it('定位台灯，继承支撑物作为参照，不能移动整张桌子或滑到桌面左边', () => {
    expect(focusForTurn(scene, intention)).toBe('lamp')
    expect(groundCanvasEdit(scene, intention, stale, 'desk')).toMatchObject({
      op: 'moveItem',
      item: 3,
      near: 2,
      relation: 'left',
      onFloor: true,
    })
  })
  it('补充落点时不把目的地当成主体，投诉中点名也不会变成执行指令', () => {
    const history = [{ user: intention, assistant: '没有核对到参照物。也许你是指米家智能台灯？' }]
    expect(groundCanvasEdit(scene, followup, stale, 'desk', history)).toMatchObject({
      item: 3,
      near: 2,
      relation: 'left',
      onFloor: true,
    })
    expect(focusForTurn(scene, complaint, { id: 'desk' })).toBe('lamp')
    expect(() => groundCanvasEdit(scene, complaint, stale, 'desk', history)).toThrow()
  })
  it.each([
    '书桌上那盏台灯搬到右边地上',
    '把书房书桌上的灯挪到桌子右侧地面',
    '请把书房台灯移到书桌右侧的地板上',
    '把桌上的台灯放在右侧地上',
    '把书桌上的台灯挪到右手边地上',
  ])('不同说法都应落地 %s', (q) => {
    expect(groundCanvasEdit(scene, q, { op: 'moveItem', item: 4, onto: 2 }, focusForTurn(scene, q))).toMatchObject({
      item: 3,
      near: 2,
      relation: 'right',
      onFloor: true,
    })
  })
  it('书桌到茶几的桌面移动不把原书桌当成主体或目的地', () => {
    expect(groundCanvasEdit(scene, '把书桌上的台灯放到客厅茶几上', stale)).toMatchObject({ item: 3, onto: 5 })
  })
  it('桌上没有台灯时不能误选书桌、地灯或别的房间的台灯', () => {
    const empty = workingScene({ ...scope, items: scope.items.map((i) => (i.id === 'lamp' ? { ...i, y: 390 } : i)) })
    expect(() => groundCanvasEdit(empty, intention, stale, 'ceiling')).toThrow(/桌|台灯/)
  })
  it('两盏都在桌上要询问，不能按索引猜一盏', () => {
    const crowded = workingScene({
      ...scope,
      items: scope.items.map((i) => (i.id === 'mi' ? { ...i, x: 570, y: 490, roomName: '书房' } : i)),
    })
    expect(() => groundCanvasEdit(crowded, intention, stale, 'desk')).toThrow(/哪|多|两/)
    expect(groundCanvasEdit(crowded, '把书桌上的米家智能台灯放到右侧地上', stale)).toMatchObject({
      item: 4,
      near: 2,
      relation: 'right',
      onFloor: true,
    })
  })
  it('反向区分书桌和它承载的物品', () => {
    expect(focusForTurn(scene, '把书房书桌挪到客厅')).toBe('desk')
    expect(groundCanvasEdit(scene, '把书房书桌挪到客厅', stale, 'lamp')).toMatchObject({ item: 2, roomIndex: 2 })
    expect(groundCanvasEdit(scene, '把书房台灯移到书桌左侧', stale, 'desk').onFloor).toBeFalsy()
  })
})
