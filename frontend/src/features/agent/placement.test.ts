import { describe, expect, it } from 'vitest'
import { moveCommand, verifyModelMove, resolvePlacement, type Target } from './movement'

const things: Target[] = [
  { id: 'overhead', name: '客厅主灯', room: '客厅', typeKey: 'ceiling_light' },
  { id: 'study', name: '书房台灯', room: '书房', typeKey: 'desk_lamp' },
  { id: 'desk', name: '书房书桌', room: '书房', typeKey: 'desk' },
  { id: 'coffee', name: '茶几', room: '客厅', typeKey: 'table' },
  { id: 'mi', name: '米家智能台灯', room: '客厅', typeKey: 'mijia_desk_lamp' },
]
const move = { itemId: 'mi', ontoId: 'coffee', dx: 0, dy: 0 }
const turn = (user: string, assistant = '还没有移动。') => ({ user, assistant })
const previous = [turn('把米家智能台灯移动到茶几上', '你想放在哪张桌子上？')]
describe('台灯、桌面和连续追问', () => {
  it.each([
    '把米家智能台灯移动到茶几上',
    '就是把米家智能台灯放在客厅的茶几上',
    '米家智能台灯移动到茶几上',
    '帮我把小米台灯搁客厅茶几上吧',
    '米家的那盏灯，挪到茶几上去',
    '把客厅那盏台灯摆到茶几上',
    '米家智能台灯放到茶几上面',
    '把米家台灯放茶几上',
    '$layout 米家智能台灯搬到茶几上',
  ])('主灯被默认选中也不干扰 %s', (q) => {
    expect(moveCommand(q, things, 'overhead')).toEqual(move)
    expect(() => verifyModelMove(q, things, 'overhead', move)).not.toThrow()
    expect(() => verifyModelMove(q, things, 'overhead', { ...move, itemId: 'study' })).toThrow()
  })
  it.each(['移动到茶几上', '就是移动到客厅的茶几上', '把它放在茶几上吧', '就放那儿吧', '客厅那张', '米家智能台灯'])(
    '补充上一轮缺少的信息 %s',
    (q) => {
      expect(resolvePlacement(q, things, 'overhead', previous)).toMatchObject({ move })
    },
  )
  it('只从用户明确说过的内容续接，不能跟着错误的主灯解释走', () => {
    const h = [
      turn('米家智能台灯移动到客厅的茶几上'),
      turn('这个台灯不属于当前家庭吗', '你当前选中的是客厅主灯。'),
      turn('那为什么不能移动到茶几上', '主灯不能放在桌面。'),
      turn('现在可以移动了吗', '要移过去吗？'),
    ]
    expect(resolvePlacement('移动到茶几上', things, 'overhead', h)).toMatchObject({ move })
    expect(resolvePlacement('移动到茶几上', things, 'overhead', [...h, turn('算了，别动了')])).not.toHaveProperty(
      'move',
    )
    expect(
      resolvePlacement('移动到茶几上', things, 'overhead', [...h, turn('帮我规划一下周末的早餐')]),
    ).not.toHaveProperty('move')
  })
  it.each([
    '米家智能台灯',
    '米家智能台灯在哪',
    '现在可以移动了吗',
    '能不能挪到茶几上？',
    '为什么不能移到茶几上',
    '先别把米家台灯移到茶几上',
    '不要放在茶几上',
    '晚点把米家台灯放茶几上',
    '米家台灯放在茶几上合适吗',
    '如果把台灯挪到茶几上呢',
    '米家台灯挪到茶几旁边',
    '把米家台灯放到茶几上方的墙上',
  ])('不把讨论或旁边的位置当成桌面 %s', (q) => {
    expect(resolvePlacement(q, things, 'overhead', [])).toBeUndefined()
  })
  it('源和目标分别限定房间，澄清一个名称不丢另一个', () => {
    const more = [...things, { ...things[3], id: 'other', room: '阳台' }]
    expect(resolvePlacement('米家智能台灯移到茶几上', more, 'overhead')).toMatchObject({
      ask: expect.stringMatching(/客厅.*阳台/),
    })
    expect(resolvePlacement('阳台那张', more, 'overhead', previous)).toMatchObject({
      move: { ...move, ontoId: 'other' },
    })
    expect(moveCommand('把书房台灯放到客厅的茶几上', more)).toEqual({ ...move, itemId: 'study' })
    expect(moveCommand('把米家智能台灯移到书房书桌上', things)).toEqual({ ...move, ontoId: 'desk' })
  })
  it('模糊台灯名不能被模型换成选中的主灯', () => {
    expect(resolvePlacement('台灯挪到茶几上', things, 'overhead')).toMatchObject({
      ask: expect.stringContaining('米家智能台灯'),
    })
    expect(resolvePlacement('把客厅主灯放在茶几上', things, 'mi')).toMatchObject({
      ask: expect.stringContaining('客厅主灯'),
    })
    expect(resolvePlacement('放茶几上', things, 'mi')).toMatchObject({ move })
    expect(resolvePlacement('把它放到茶几上', things, 'mi', [turn('刚才的就算了')])).toMatchObject({ move })
  })
  it('允许其他接入的台灯，不接受跨房错配、反向或改桌', () => {
    const hk = things.map((i) => (i.id === 'mi' ? { ...i, name: '苹果台灯', typeKey: 'homekit_desk_lamp' } : i))
    expect(moveCommand('把苹果台灯放到茶几上', hk)).toEqual(move)
    expect(() => verifyModelMove('把书房台灯移到茶几上', things, 'overhead', move)).toThrow()
    expect(() => verifyModelMove('米家台灯移到茶几上', things, 'overhead', { ...move, ontoId: 'desk' })).toThrow()
    expect(() => verifyModelMove('米家智能台灯', things, 'overhead', move)).toThrow()
  })
})
