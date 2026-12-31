import { describe, expect, it } from 'vitest'
import type { AssistantScope } from './AgentProvider'
import { workingScene, type CanvasEdit } from './editorActions'
import { focusForTurn, groundCanvasEdit } from './spatialIntent'

// Both bedrooms use identical labels. Only the plan knows which lamp is on which desk.
const rooms = [
  { hash: 'dining', name: '餐厅' },
  { hash: 'small', name: '次卧' },
  { hash: 'main', name: '主卧' },
]
const types = [
  { key: 'desk', name: '书桌', defaultWidth: 140, defaultDepth: 60 },
  { key: 'desk_lamp', name: '台灯', defaultWidth: 18, defaultDepth: 18 },
  { key: 'table', name: '茶几', defaultWidth: 90, defaultDepth: 55 },
  { key: 'mijia_sensor_th', name: '温湿度计', defaultWidth: 5, defaultDepth: 5 },
].map((t) => ({ ...t, mount: 'floor' }))
const objects = [
  { id: 'other', name: '阅读灯', typeKey: 'desk_lamp', roomHash: 'small', x: 705, y: 300, rotation: 0 },
  { id: 'smallDesk', name: '书桌', typeKey: 'desk', roomHash: 'small', x: 700, y: 300, rotation: 0 },
  { id: 'floor', name: '阅读灯', typeKey: 'desk_lamp', roomHash: 'main', x: 355, y: 320, rotation: 0 },
  { id: 'coffee', name: '茶几', typeKey: 'table', roomHash: 'dining', x: 260, y: 780, rotation: 0 },
  { id: 'mainDesk', name: '书桌', typeKey: 'desk', roomHash: 'main', x: 300, y: 320, rotation: 90 },
  { id: 'sensor', name: '温湿度计', typeKey: 'mijia_sensor_th', roomHash: 'dining', x: 270, y: 780, rotation: 0 },
  { id: 'reading', name: '阅读灯', typeKey: 'desk_lamp', roomHash: 'main', x: 300, y: 370, rotation: 15 },
]
function home(items = objects) {
  return workingScene({
    selected: items.find((i) => i.id === 'floor'),
    plan: { rooms },
    types,
    items,
  } as unknown as AssistantScope)
}
const scene = home()
const request = '把主卧书桌上的台灯挪到左侧地面'
const stale: CanvasEdit = { op: 'moveItem', item: 5, near: 1, relation: 'right', againstWall: true }
const failed = [{ user: request, assistant: '还没有移动。你想把次卧的阅读灯放在哪儿？' }]

function expectFloorMove(edit: CanvasEdit, item: number, near: number, relation: 'left' | 'right') {
  expect(edit).toMatchObject({ op: 'moveItem', item, near, relation, onFloor: true })
  expect(edit.onto).toBeFalsy()
  expect(edit.againstWall).toBeFalsy()
  expect(edit.dx || edit.dy).toBeFalsy()
}

describe('按当前户型分辨同名的桌子和灯', () => {
  it.each([
    [request, 'left'],
    ['移动主卧书桌上的台灯到右边的地板上', 'right'],
    ['把主卧写字台上那盏灯搁在左手边地上', 'left'],
  ] as const)('默认选中桌外同名灯，模型误选书桌 · %s', (text, side) => {
    expect(focusForTurn(scene, text, { id: 'other', selection: 'floor' })).toBe('reading')
    expectFloorMove(groundCanvasEdit(scene, text, stale, 'other'), 7, 5, side)
  })

  it('斜放时排除仅落在外接框内的灯，物品重排后重新取序号', () => {
    const diagonal = objects.map((i) => {
      if (i.id === 'mainDesk') return { ...i, rotation: 45 }
      if (i.id === 'reading') return { ...i, x: 335, y: 355 }
      if (i.id === 'floor') return { ...i, x: 350, y: 270 }
      return i
    })
    const reordered = home(diagonal.reverse())
    expectFloorMove(groundCanvasEdit(reordered, request, { op: 'moveItem', item: 7, onto: 5 }), 1, 3, 'left')
  })

  it('跨房间时分别约束来源和落点', () => {
    const text = '把主卧书桌上的台灯搬到次卧书桌右边的地板上'
    expectFloorMove(groundCanvasEdit(scene, text, stale, 'other'), 7, 2, 'right')
  })

  it('同样的支撑关系也适用于茶几上的温湿度计', () => {
    const text = '将餐厅茶几上的温湿度计放到右侧地板上'
    expectFloorMove(groundCanvasEdit(scene, text, { op: 'moveItem', item: 4, onto: 5 }), 6, 4, 'right')
  })

  it('转动桌上的灯只改变灯本身的角度', () => {
    const text = '把主卧书桌上的台灯逆时针旋转九十度'
    const edit = groundCanvasEdit(scene, text, { op: 'updateItem', item: 5, rotation: 0 }, 'floor')
    expect(edit).toMatchObject({ op: 'updateItem', item: 7, rotation: 285 })
    expect(edit.x ?? edit.y).toBeUndefined()
  })

  it.each([
    '把书桌上的台灯放到左边地上',
    '把餐厅书桌上的台灯放到左侧地板上',
    '把主卧书桌上的温湿度计搬到右侧地面',
    '把餐厅的温湿度计放到书桌右侧的地板上',
    '把主卧书桌上的台灯移到餐厅书桌左边地上',
  ])('物品或落点无法唯一确定时不接受模型猜测 · %s', (text) => {
    expect(() => groundCanvasEdit(scene, text, stale, 'other')).toThrow()
  })
})

describe('追问补全和更正', () => {
  it('上次助手猜错了物品，本轮补充的是另一间房里的位置', () => {
    const text = '次卧书桌右侧的地板'
    expectFloorMove(groundCanvasEdit(scene, text, stale, 'mainDesk', failed), 7, 2, 'right')
  })

  it('明确换物品后不带回旧灯和旧桌子', () => {
    const text = '换成餐厅的温湿度计，挪到次卧书桌左边地上'
    expectFloorMove(groundCanvasEdit(scene, text, stale, 'reading', failed), 6, 2, 'left')
  })

  it('用户只纠正对象时更新焦点，等下一条位置指令再动', () => {
    const correction = '我说的是主卧书桌上的台灯'
    const focus = focusForTurn(scene, correction, { id: 'other', selection: 'floor' })
    expect(focus).toBe('reading')
    expect(() => groundCanvasEdit(scene, correction, stale, focus, failed)).toThrow()
    const history = [...failed, { user: correction, assistant: '明白了，是主卧的阅读灯。' }]
    expectFloorMove(groundCanvasEdit(scene, '放到餐厅茶几右边地上', stale, focus, history), 7, 4, 'right')
  })

  it('未完成请求中的灯已被移除，不把当前序号或邻近的灯当替身', () => {
    const changed = home(objects.filter((i) => i.id !== 'reading'))
    expect(() => groundCanvasEdit(changed, '次卧书桌右侧地上', stale, 'reading', failed)).toThrow()
  })

  it('用户取消后只说一个位置，没有待移动物品可沿用', () => {
    const history = [...failed, { user: '算了，取消移动', assistant: '好的。' }]
    const unselected = { ...scene, selectedId: undefined }
    expect(() => groundCanvasEdit(unselected, '次卧书桌左侧地板', stale, undefined, history)).toThrow()
  })

  it.each(['先别挪主卧书桌上的台灯', '如果把主卧书桌上的灯放到地上呢', '刚才为什么要挪书桌'])(
    '历史里的请求不授权当下执行 · %s',
    (text) => {
      expect(() => groundCanvasEdit(scene, text, stale, 'reading', failed)).toThrow()
    },
  )

  it.each<CanvasEdit>([
    { op: 'control', item: 7, capability: 'on', value: true },
    { op: 'addItem', name: '阅读灯', typeKey: 'desk_lamp', roomIndex: 3 },
    { op: 'selection', action: 'move', items: [5, 7], dx: -80 },
    { op: 'updateItem', item: 5, name: '阅读灯', x: 230, y: 320 },
  ])('单件移动不接受模型改成其他操作 · $op', (proposal) => {
    expect(() => groundCanvasEdit(scene, request, proposal, 'reading')).toThrow()
  })

  it('允许模型把口语化的落点映射到现有物品', () => {
    const text = '把它挪到孩子写作业的地方旁边'
    const proposal: CanvasEdit = { op: 'moveItem', item: 6, near: 2, relation: 'beside' }
    expect(groundCanvasEdit(scene, text, proposal, 'sensor')).toMatchObject(proposal)
  })
})
