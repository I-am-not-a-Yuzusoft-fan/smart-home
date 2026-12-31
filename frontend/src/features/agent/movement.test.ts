import { describe, expect, it } from 'vitest'
import { moveCommand, isAgentUndo, verifyModelMove } from './movement.ts'

const targets = [
  { id: 'desk', name: '茶几', typeKey: 'table', room: '客厅' },
  { id: 'lamp', name: '台灯', typeKey: 'desk_lamp', room: '客厅' },
]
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
  it('只在有选中目标时解析代词', () => {
    expect(moveCommand('把它往右挪30厘米', targets, 'desk')).toEqual({ itemId: 'desk', dx: 30, dy: 0 })
    expect(() => moveCommand('把它往右挪30厘米', targets)).toThrow()
    expect(moveCommand('把台灯往右挪30厘米', targets, 'desk').itemId).toBe('lamp')
  })
  it.each([
    '这个画的不对',
    '这个画得不对！',
    '撤回',
    '请撤销刚才的移动',
    '这个不对',
    '还原上一步',
    '你画错了',
    '这张户型图画的不对，帮我撤回',
  ])('撤回 %s', (s) => expect(isAgentUndo(s)).toBe(true))
  it.each(['怎么撤回', '不要撤销', '撤销吗？', '你画错了吗', '取消', '我说这个不对怎么办', '如果画错了怎么办'])(
    '不撤回 %s',
    (s) => expect(isAgentUndo(s)).toBe(false),
  )
  it('模型不能调换指代目标、物品与明确位移', () => {
    const move = { itemId: 'lamp', dx: 30, dy: 0 }
    expect(() => verifyModelMove('把它向右移动30厘米', targets, 'desk', move)).toThrow()
    expect(() => verifyModelMove('把茶几向右移动30厘米', targets, 'lamp', move)).toThrow()
    expect(() => verifyModelMove('把台灯向左移动30厘米', targets, 'lamp', move)).toThrow()
    expect(() => verifyModelMove('把台灯向右移动30厘米', targets, 'lamp', move)).not.toThrow()
  })
  it('识别桌面放灯', () => {
    expect(moveCommand('把它放在茶几上', targets, 'lamp')).toEqual({ itemId: 'lamp', ontoId: 'desk', dx: 0, dy: 0 })
    expect(moveCommand('把台灯移到茶几上', targets)).toEqual({ itemId: 'lamp', ontoId: 'desk', dx: 0, dy: 0 })
  })
})
