import { describe, expect, it } from 'vitest'
import { readBundle, widthFrom, combine } from './importDraft.ts'
import { interpret, schedule } from './intent.ts'
import { repair, compareGeometry, edges, correlateWalls } from './vision.ts'
import type { AgentItem, Dashboard } from './client.ts'
import { toggleGrant } from './AgentPermissions.tsx'

const home: Dashboard = {
  zone: 'Asia/Shanghai',
  now: '2026-12-31T23:55:12+08:00',
  revision: 1,
  tools: {
    enabled: true,
    dot: true,
    trace: true,
    import: true,
    learn: false,
    lights: false,
    control: true,
    physical: false,
    memory: true,
    reminders: true,
    inventory: true,
  },
  items: [
    { name: '阅读灯', typeName: '台灯', room: '书房', typeKey: 'lamp', on: false, memo: { note: '' } } as AgentItem,
  ],
}
const item = { name: '主灯', typeKey: 'lamp', x: 5, y: 55 }
const rectangle = [
  { ax: 0, ay: 0, bx: 300, by: 0 },
  { ax: 300, ay: 0, bx: 300, by: 150 },
  { ax: 0, ay: 150, bx: 300, by: 150 },
  { ax: 0, ay: 0, bx: 0, by: 150 },
].map((w) => ({ ...w, thickness: 10, openings: [] }))
describe('Agent 导入', () => {
  it('提示词默认选择自动导入，手动描图只在明确指定时打开', () => {
    const data = { ...home, tools: { ...home.tools, trace: true } }
    expect(interpret('agent', '请帮我导入户型和修复错位', data)).toEqual({ kind: 'attach' })
    expect(interpret('agent', '手动校准', data)).toEqual({ kind: 'view', view: 'trace' })
  })
  it('投影允许的字段并剥离凭据、引用和附件指令', () => {
    const bundle = readBundle(
      JSON.stringify({
        version: 1,
        items: [
          { ...item, attrs: { binding: { token: 'never' } }, id: 'foreign', wallId: 'foreign', command: '打开灯' },
        ],
      }),
    )
    expect(bundle.items[0]).toEqual({ ...item, rotation: 0 })
    expect(combine(2, bundle).draft.append).toBe(true)
  })
  it('不同图片和 JSON 不允许混用', () => {
    expect(compareGeometry(rectangle, rectangle.slice(1))).toBe(false)
    expect(
      compareGeometry(
        rectangle,
        rectangle.map((w) => ({ ...w, ax: w.ax + 40, bx: w.bx + 40 })),
      ),
    ).toBe(true)
  })
  it('自动校正微小缝隙，不擅自弥补大缺口', () => {
    const walls = structuredClone(rectangle)
    walls[0].bx -= 5
    expect(repair(walls).walls).toEqual(rectangle)
    walls[0].bx -= 60
    expect(repair(walls).count).toBe(0)
  })
  it('物品坐标已含白边时还原平移', () => {
    const data = readBundle(
      JSON.stringify({
        items: [
          { ...item, typeKey: 'curtain', y: 40, x: 90 },
          { ...item, typeKey: 'light_strip', x: 80, y: 190 },
        ],
      }),
    )
    const v = {
      walls: rectangle,
      ratio: 1,
      bounds: { ...edges(rectangle), left: 40, top: 40 },
      score: 5,
      cutoff: 100,
      repairs: 0,
      hints: 0,
      support: 2,
    }
    expect(combine(1, data, v).draft.items?.map((p) => p.y)).toEqual([0, 150])
  })
  it('外墙总宽只接受有明确依据的尺寸', () => {
    expect(widthFrom('9.8')).toBeUndefined()
    expect(widthFrom('外墙宽度 9.8 米')).toBe(980)
    expect(widthFrom('总宽980厘米')).toBe(980)
    expect(() => widthFrom('宽60米')).toThrow()
  })
  it.each([
    {},
    { version: 2, items: [item] },
    { items: [{ ...item, x: null }] },
    { items: Array(101).fill(item) },
    { walls: [{ ax: 0, ay: 0, bx: 1, by: 2 }] },
    { unit: 'm', items: [item] },
    { openings: [{ wall: 'ghost' }], items: [item] },
  ])('拒绝坏输入 %#', (obj) => {
    expect(() => readBundle(JSON.stringify(obj))).toThrow()
  })
})
describe('Dot', () => {
  it('提醒跨年、午夜与早晚切换使用住宅时间', () => {
    expect(schedule('明早八点提醒我开窗', home)).toMatchObject({ date: '2027-01-01', minute: 480, text: '开窗' })
    expect(schedule('每天晚上九点半提醒我关灯', home)).toEqual({ minute: 1290, text: '关灯' })
    expect(schedule('10分钟后提醒我开窗', home)).toMatchObject({ date: '2027-01-01', minute: 5 })
    expect(schedule('今天24:88提醒我关灯', home)).toBeUndefined()
    expect(schedule('每天00:00提醒我检查', home)).toMatchObject({ minute: 0 })
  })
  it('只允许明确唯一设备的请求生成预览', () => {
    expect(interpret('dot', '帮我打开书房的阅读灯', home).kind).toBe('switch')
    for (const s of [
      '别开阅读灯',
      '打开全部灯',
      '开阅读灯吗',
      '关闭阅读灯然后开阅读灯',
      '开阅读灯，顺便开门',
      '提醒我关闭阅读灯',
      '如果到家打开阅读灯',
    ]) {
      expect(interpret('dot', s, home).kind).not.toBe('switch')
    }
    expect(interpret('dot', '打开阅读灯', { ...home, items: home.items.concat(home.items) }).kind).toBe('say')
    expect(interpret('dot', '每天21:00提醒我打开阅读灯', home).kind).toBe('add')
    expect(interpret('dot', '记住 打开阅读灯', home).kind).toBe('add')
    expect(interpret('agent', '打开阅读灯', home).kind).not.toBe('switch')
  })
  it('撤权连带清除真机和导入许可', () => {
    const grants = { ...home.tools, physical: true }
    for (const grant of ['inventory', 'dot', 'control'] as const)
      expect(toggleGrant(grants, grant, false).physical).toBe(false)
    expect(toggleGrant(grants, 'trace', false).import).toBe(false)
  })
})

it('模型多画隔墙时以重复识别一致的原图修正，不覆盖不可靠结果和不一致的外框', () => {
  const mistaken = [...rectangle, { ax: 150, ay: 0, bx: 150, by: 150, thickness: 10, openings: [] }]
  const pixels = { walls: rectangle, support: 2, hints: 0, repairs: 0 }
  expect(correlateWalls(mistaken, pixels)).toBe('correct')
  expect(correlateWalls(rectangle, pixels)).toBe('match')
  expect(correlateWalls(mistaken, { ...pixels, support: 1 })).toBe('unclear')
  expect(correlateWalls(mistaken, { ...pixels, hints: 5 })).toBe('unclear')
  const taller = rectangle.map(w => ({...w,ay:w.ay*2,by:w.by*2}))
  expect(correlateWalls(mistaken, { ...pixels, walls: taller })).toBe('unclear')
  const many = [50,100,150,200,250].map(ax => ({ ax, ay:0, bx:ax, by:150, thickness:10, openings:[] }))
  expect(correlateWalls([...rectangle, ...many], pixels)).toBe('unclear')
  const door = { kind: 'door' as const, offset: 10, width: 80 }
  const withDoor = mistaken.map((w,i) => i===0 ? {...w,openings:[door]} : w)
  expect(correlateWalls(withDoor, pixels)).toBe('unclear')
  const at = (offset: number) => rectangle.map((w,i) => i===0 ? {...w,openings:[{...door,offset}]} : w)
  expect(correlateWalls(at(12), { ...pixels, walls: at(10) })).toBe('match')
  expect(correlateWalls(at(30), { ...pixels, walls: at(10) })).toBe('correct')
})
