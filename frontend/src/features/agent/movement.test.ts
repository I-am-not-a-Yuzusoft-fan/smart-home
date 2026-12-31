import { describe, expect, it } from 'vitest'
import { moveCommand, moveDraft, draftChanges } from './movement.ts'
import type { PlanPreview, Draft } from './client.ts'

const targets = [
  { id: 'desk', name: '茶几', typeKey: 'table', room: '客厅' },
  { id: 'lamp', name: '台灯', typeKey: 'desk_lamp', room: '客厅' },
]
const objects = targets.map((t) => ({ ...t, x: 150, y: 125, rotation: 0, roomName: t.room, fixed: false }))
const draft: Draft = { version: 1, automatic: true, walls: [], items: objects }
const before = { layout: { objects, names: [] } } as unknown as PlanPreview
describe('家具移动', () => {
  it.each([
    ['把茶几右移30厘米', 30, 0],
    ['茶几向左移动半米', -50, 0],
    ['茶几往上挪1.2米', 0, -120],
    ['茶几向下移动 15 cm', 0, 15],
  ] as const)('换算位移 %s', (text, dx, dy) => {
    expect(moveCommand(text, targets)).toEqual({ itemId: 'desk', dx, dy })
  })
  it('仅选择同名物品的明确房间', () => {
    const more = [...targets, { ...targets[0], room: '阳台', id: 'other' }]
    expect(() => moveCommand('茶几右移10厘米', more)).toThrow()
    expect(moveCommand('客厅茶几右移10厘米', more).itemId).toBe('desk')
  })
  it.each(['不要把茶几向右移1米', '把茶几右移50', '把茶几向左移动30米向上移动10米', '茶几右移90米', '沙发右移1米'])(
    '不给不明确的请求生成操作 %s',
    (text) => {
      expect(() => moveCommand(text, targets)).toThrow()
    },
  )
  it('茶几和台灯一起预览，不改原草稿', () => {
    const next = moveDraft('茶几右移30厘米', draft, before)
    expect(next.items?.map((i) => i.x)).toEqual([180, 180])
    expect(draft.items?.map((i) => i.x)).toEqual([150, 150])
    const changes = draftChanges(before, {
      ...before,
      layout: { ...before.layout, objects: objects.map((o) => ({ ...o, x: 180 })) },
    })
    expect(changes.map((c) => [c.fromX, c.x])).toEqual([
      [150, 180],
      [150, 180],
    ])
  })
  it('识别桌面放灯', () => {
    expect(moveCommand('把台灯移到茶几上', targets)).toEqual({ itemId: 'lamp', ontoId: 'desk', dx: 0, dy: 0 })
  })
})
