import { describe, expect, it } from 'vitest'
import type { CanvasEdit } from './editorActions'
import type { Scene } from './sceneReferences'
import { groundCanvasEdit, workForTurn } from './spatialIntent'
import { decodeFocus } from './workMemory'

// One household. Two lamps share the desk, two rooms have a purifier with
// the same nickname, and both the small study and the alcove are empty.
const scene: Scene = {
  selectedId: 'plain',
  rooms: [
    { hash: 'study', name: '书房' },
    { hash: 'living', name: '客厅' },
    { hash: 'small', name: '小书房' },
    { hash: 'alcove', name: '暖阁' },
  ],
  items: [
    {
      id: 'plain',
      name: '台灯',
      typeKey: 'desk_lamp',
      typeName: '智能台灯',
      room: '书房',
      rotation: 0,
      supportedBy: 'desk',
    },
    {
      id: 'mi',
      name: '流萤',
      typeKey: 'mijia_desk_lamp',
      typeName: '米家智能台灯',
      room: '书房',
      rotation: 0,
      supportedBy: 'desk',
    },
    { id: 'desk', name: '写字台', typeKey: 'desk', typeName: '书桌', room: '书房', rotation: 0 },
    { id: 'tea', name: '茶几', typeKey: 'table', typeName: '茶几', room: '客厅', rotation: 0 },
    { id: 'study-air', name: '白塔', typeKey: 'purifier', typeName: '空气净化器', room: '书房', rotation: 0 },
    { id: 'living-air', name: '白塔', typeKey: 'purifier', typeName: '空气净化器', room: '客厅', rotation: 0 },
  ],
}

function ask(text: string, edit: CanvasEdit) {
  const focus = workForTurn(scene, text)
  return groundCanvasEdit(scene, text, edit, focus?.id, [], focus)
}

describe('同一户型中口语换桌与指代', () => {
  it('跨房移动后保留原物品名，名字中的旧房间不替代用户另说的房间', () => {
    const moved = {
      ...scene,
      items: scene.items.map((i) =>
        i.id === 'mi' ? { ...i, room: '客厅', supportedBy: 'tea', name: '书房米家台灯' } : i,
      ),
    }
    const edit: CanvasEdit = { op: 'moveItem', item: 2, near: 4, relation: 'right' }
    expect(groundCanvasEdit(moved, '把书房米家台灯移到茶几右边', edit)).toMatchObject(edit)
    expect(groundCanvasEdit(moved, '把客厅里那盏书房米家台灯移到茶几右边', edit)).toMatchObject(edit)
    expect(() => groundCanvasEdit(moved, '把小书房的书房米家台灯移到茶几右边', edit)).toThrow()
    expect(() => groundCanvasEdit(moved, '把书房的米家台灯移到茶几右边', edit)).toThrow()
  })

  it('碰到相邻房间名不能只按短的家具名字认物品', () => {
    const nested = { ...scene, items: scene.items.map((i) => (i.id === 'mi' ? { ...i, name: '书房米家台灯' } : i)) }
    expect(() => groundCanvasEdit(nested, '把小书房米家台灯挪到茶几上', { op: 'moveItem', item: 2, onto: 4 })).toThrow()
  })

  it.each(['把书房的米家台灯放到客厅茶几上', '把写字台上的米家台灯放到茶几上'])(
    '普通灯恰好叫“台灯”也不能覆盖明确的品牌限定 %s',
    (text) => {
      const proposal: CanvasEdit = { op: 'moveItem', item: 2, onto: 4 }
      expect(ask(text, proposal)).toMatchObject(proposal)
    },
  )

  it('空房间内没有用户点名的家具，不能改动其他房间的同名物品', () => {
    expect(() => ask('把暖阁的写字台移到茶几右侧', { op: 'moveItem', item: 3, near: 4, relation: 'right' })).toThrow()
  })

  it('小书房没有米家灯，不能挪走书房里的那盏', () => {
    expect(() => ask('把小书房的米家那盏挪到茶几上', { op: 'moveItem', item: 2, onto: 4 })).toThrow()
  })

  it('小书房是明确的空目标房间，不应同时命中书房', () => {
    const move: CanvasEdit = { op: 'moveItem', item: 2, roomIndex: 3 }
    expect(ask('把流萤挪到小书房', move)).toMatchObject(move)
  })

  it('桌面只是来源，微调点名的灯时不应把书桌当成第二件待移动的物品', () => {
    const move: CanvasEdit = { op: 'moveItem', item: 2, dx: 10, dy: 0 }
    expect(ask('把写字台上的流萤往右移十厘米', move)).toMatchObject(move)
    for (const bad of [{ dx: -10 }, { dx: 15 }, { dy: 5 }]) {
      expect(() => ask('把写字台上的流萤往右移十厘米', { ...move, ...bad })).toThrow()
    }
  })

  it('两台净化器重名时先追问，指定来源后允许移进空房间', () => {
    const move: CanvasEdit = { op: 'moveItem', item: 6, roomIndex: 4 }
    expect(() => ask('把白塔搬到暖阁', move)).toThrow()
    expect(ask('把书房的白塔搬到暖阁', move)).toMatchObject({ item: 5, roomIndex: 4 })
  })

  it('被打断后只补落点，继续移动米家灯，不能改成仍被选中的普通灯', () => {
    const user = '帮我把小米那盏挪到，呃……'
    const history = [{ user, assistant: '想把流萤挪到哪里？' }]
    const pending = decodeFocus(JSON.parse(JSON.stringify(workForTurn(scene, user) ?? null)))
    expect(pending?.id).toBe('mi')
    const text = '就茶几右侧的地上吧'
    const focus = workForTurn(scene, text, pending, history)
    const proposal: CanvasEdit = { op: 'moveItem', item: 1, near: 4, relation: 'right' }
    expect(groundCanvasEdit(scene, text, proposal, focus?.id, history, focus)).toMatchObject({
      item: 2,
      near: 4,
      relation: 'right',
      onFloor: true,
    })
  })
})

describe('回答上轮澄清时只报一个房间', () => {
  const home: Scene = {
    ...scene,
    selectedId: 'living-air',
    items: scene.items.map((i) =>
      i.id === 'plain' ? { ...i, name: '阅读灯' } : i.id === 'mi' ? { ...i, room: '客厅', supportedBy: undefined } : i,
    ),
  }
  const lamps = [{ user: '把台灯挪到茶几上', assistant: '你想把哪盏灯放在茶几上？' }]
  const proposal: CanvasEdit = { op: 'moveItem', item: 2, onto: 4 }

  it.each(['书房', '书房的', '就书房那个', '书房那盏', '嗯，书房里的那盏吧'])(
    '补充来源，不能沿用默认选中项或模型猜错的序号 %s',
    (s) => {
      const w = workForTurn(home, s, undefined, lamps)
      expect(w).toMatchObject({ id: 'plain', place: { phase: 'requested', surface: 'tabletop', anchorId: 'tea' } })
      expect(groundCanvasEdit(home, s, proposal, w?.id, lamps, w)).toEqual({ op: 'moveItem', item: 1, onto: 4 })
    },
  )

  it('有两个相同昵称也能根据房间澄清，保留原来的目的地', () => {
    const h = [{ user: '把白塔搬到暖阁', assistant: '有两件叫白塔的，哪一件？' }]
    const w = workForTurn(home, '书房的', undefined, h)
    expect(w).toMatchObject({ id: 'study-air', place: { phase: 'requested', roomHash: 'alcove' } })
    expect(groundCanvasEdit(home, '书房的', { op: 'moveItem', item: 6, roomIndex: 1 }, w?.id, h, w)).toMatchObject({
      item: 5,
      roomIndex: 4,
    })
  })

  it('只补目标房间，原本那盏灯不变', () => {
    const two = { ...home, items: [...home.items, { ...home.items[3], id: 'coffee2', room: '暖阁' }] }
    const h = [{ user: '把书房的台灯放在茶几上', assistant: '哪一张茶几？' }]
    const w = workForTurn(two, '暖阁的', undefined, h)
    expect(w).toMatchObject({ id: 'plain', place: { anchorId: 'coffee2' } })
    expect(groundCanvasEdit(two, '暖阁的', proposal, w?.id, h, w)).toEqual({ op: 'moveItem', item: 1, onto: 7 })
  })

  it('用户没说完时，房间可以直接补充为目的地', () => {
    const h = [{ user: '帮我把书房的白塔挪到，呃……', assistant: '你想把它移动到哪儿？' }]
    const w = workForTurn(home, '嗯，暖阁吧', undefined, h)
    expect(w).toMatchObject({ id: 'study-air', place: { roomHash: 'alcove' } })
    expect(groundCanvasEdit(home, '嗯，暖阁吧', { op: 'moveItem', item: 2, roomIndex: 3 }, w?.id, h, w)).toMatchObject({
      item: 5,
      roomIndex: 4,
    })
  })

  it('同一房间仍有多个候选、房间为空或已取消时不代选', () => {
    for (const [where, answer, h] of [
      [home, '小书房的', lamps],
      [scene, '书房的', lamps],
      [home, '书房的', [...lamps, { user: '算了', assistant: '已取消。' }]],
    ] as const) {
      expect(() => groundCanvasEdit(where, answer, proposal, 'mi', [...h])).toThrow()
    }
    expect(() => groundCanvasEdit(home, '书房的', { op: 'control', item: 2 }, 'mi', lamps)).toThrow()
  })

  it('明确点名的旧物品不在指定房间，不能换成房里另一件同类物品', () => {
    const renamed = { ...home, items: home.items.map((i) => (i.id === 'mi' ? { ...i, name: '流萤台灯' } : i)) }
    expect(() =>
      groundCanvasEdit(renamed, '把书房的流萤台灯移动到茶几右侧', {
        op: 'moveItem',
        item: 1,
        near: 4,
        relation: 'right',
      }),
    ).toThrow()
  })
})
