import { describe, it, expect } from 'vitest'
import type { Item } from '../../api/client'
import { bindingIntent, bindingSummary } from './bindingIntent'
const mi = { name: '米家智能台灯', typeKey: 'mijia_desk_lamp', id: 'mi', attrs: {} }
const sensor = {
  name: '卧室温湿度计',
  typeKey: 'mijia_sensor_th',
  id: 's',
  attrs: { binding: { mode: 'identity', model: 'test', deviceId: 'private-123456' } },
}
const connected = {
  ...mi,
  id: 'bound',
  name: '已绑定灯',
  attrs: { binding: { deviceId: 'private-123456', model: 'test', ip: '192.168.1.100' } },
}
const items = [mi, sensor, connected] as Item[]
describe('已授权的扫码交接', () => {
  const oldLamps = ['客厅', '书房'].map((roomName) => ({
    ...mi,
    kind: 'device',
    name: '米家台灯',
    id: roomName,
    roomName,
  })) as Item[]
  it('同名旧灯只能依据明确的房间定位，不能采用模型给出的另一个房间', () => {
    const request = bindingIntent('帮我绑定书房的米家台灯', oldLamps, { op: 'bindDevice', item: 1 })
    expect(request).toMatchObject({ itemId: '书房', title: '书房 · 米家台灯', typeKey: 'mijia_desk_lamp' })
  })
  it('自定义空房间和缺失的旧物品不得转成新建设备', () => {
    const rooms = [{ name: '暖阁' }]
    const stale = bindingIntent('绑定暖阁的米家台灯', oldLamps.slice(0, 1), { op: 'bindDevice', item: 1 }, rooms)
    const missing = bindingIntent('重新绑定暖阁的米家台灯', [], { op: 'bindDevice' }, rooms)
    expect(stale?.clarification).toContain('未绑定')
    expect(missing?.clarification).toContain('未绑定')
  })
  it('重叠房间名按完整名称处理，明确提及两个房间则澄清', () => {
    const scene = [oldLamps[0], { ...oldLamps[1], roomName: '小客厅' }]
    const edit = { op: 'bindDevice', item: 1 } as const
    expect(bindingIntent('绑定小客厅米家台灯', scene, edit)?.title).toBe('小客厅 · 米家台灯')
    expect(bindingIntent('绑定客厅和小客厅的米家台灯', scene, edit)?.clarification).toContain('未绑定')
  })
  it('当用户明确指定另一个房间，不把错误的控制提案转为扫码', () => {
    expect(bindingIntent('打开书房的米家台灯', oldLamps, { op: 'control', item: 1 })?.clarification).toContain('未绑定')
  })
  it.each([
    ['绑定米家台灯', oldLamps],
    ['重新绑定卧室的米家台灯', oldLamps],
    ['扫码绑定书房的米家台灯', oldLamps.slice(0, 1)],
    ['绑定书房的米家台灯', [oldLamps[1], { ...oldLamps[1], id: 'duplicate' }]],
    ['绑定客厅和书房的米家台灯', oldLamps],
  ] as const)('有歧义时只澄清，不预选旧灯或变成新增请求 %s', (text, scene) => {
    const request = bindingIntent(text, [...scene], { op: 'bindDevice', item: 1 })
    expect(request?.clarification).toContain('未绑定')
    expect(request?.itemId).toBeUndefined()
    expect(request?.typeKey).toBeUndefined()
  })
  it('绑定其他品类、明确新增和泛称扫码均不能复用模型选中的旧灯', () => {
    expect(bindingIntent('绑定米家温湿度计', oldLamps, { op: 'bindDevice', item: 1 })).toEqual({
      title: '米家智能设备',
      typeKey: 'sensor_th',
    })
    expect(bindingIntent('绑定一盏新的米家台灯', oldLamps, { op: 'bindDevice', item: 1 })).toEqual({
      title: '米家智能设备',
      typeKey: 'mijia_desk_lamp',
    })
    expect(bindingIntent('扫码绑定米家智能设备', oldLamps, { op: 'bindDevice', item: 1 })).toEqual({
      title: '米家智能设备',
    })
  })
  it('泛称米家设备时，模型不能替用户预选台灯或复用已有物品', () => {
    expect(bindingIntent('扫码接入米家智能设备', items, { op: 'bindDevice', item: 1 })).toEqual({
      title: '米家智能设备',
    })
    expect(bindingIntent('添加小米设备', items, { op: 'addItem', typeKey: 'mijia_desk_lamp' })).toEqual({
      title: '米家智能设备',
    })
    expect(bindingIntent('添加米家台灯', items, { op: 'addItem', typeKey: 'sensor_th' })).toEqual({
      title: '米家智能设备',
      typeKey: 'mijia_desk_lamp',
    })
    expect(bindingIntent('添加普通台灯', items, { op: 'addItem', typeKey: 'mijia_desk_lamp' })).toBeUndefined()
    expect(bindingIntent('添加温湿度计', items, { op: 'bindDevice', item: 1 })).toBeUndefined()
    expect(
      bindingIntent('打开已绑定灯', [{ ...items[2], attrs: { bound: true } }], { op: 'control', item: 1 }),
    ).toBeUndefined()
  })
  it('普通控制和 HomeKit 配对不因模型选错设备切换到米家扫码', () => {
    const ordinary: Item = { ...items[0], kind: 'device', id: 'normal', typeKey: 'desk_lamp', name: '书房阅读灯' }
    const scene = [...items, ordinary]
    expect(bindingIntent('打开书房阅读灯', scene, { op: 'control', item: 1 })).toBeUndefined()
    expect(bindingIntent('打开普通台灯', scene, { op: 'control', item: 1 })).toBeUndefined()
    expect(bindingIntent('配对 HomeKit 台灯', scene, { op: 'bindDevice', item: 1 })).toBeUndefined()
    expect(bindingIntent('添加一盏模拟台灯', scene, { op: 'bindDevice', item: 1 })).toBeUndefined()
  })
  it('泛称设备可选择品类，明确类型要与服务端结果相符', () => {
    expect(bindingIntent('往画布上放一个米家智能设备', items, { op: 'bindDevice' })).toMatchObject({
      title: '米家智能设备',
    })
    expect(bindingIntent('添加一个米家温湿度传感器', items, { op: 'addItem', typeKey: 'sensor_th' })).toMatchObject({
      typeKey: 'sensor_th',
    })
    expect(bindingIntent('添加米家智能台灯到书桌上', items, { op: 'addItem', typeKey: 'desk_lamp' })).toMatchObject({
      typeKey: 'mijia_desk_lamp',
    })
    expect(bindingIntent('请扫码绑定米家智能台灯', items, { op: 'bindDevice', item: 1 })).toMatchObject({
      itemId: 'mi',
    })
    expect(bindingIntent('打开米家智能台灯', items, { op: 'control', item: 1 })).toMatchObject({ itemId: 'mi' })
    expect(bindingIntent('打开已绑定灯', items, { op: 'control', item: 3 })).toBeUndefined()
  })
  it.each([
    '米家智能设备要怎么绑定？',
    '米家智能台灯多少钱',
    '可以加米家设备吗',
    '不需要扫码',
    '请别绑定设备',
    '介绍下米家设备',
    '先不要加米家传感器',
    '给我添加普通台灯',
  ])('问题或普通添加不应发起扫码 %s', (q) => {
    expect(bindingIntent(q, items)).toBeUndefined()
  })
  it('已有物品编辑、删除、取消不触发自动绑定', () => {
    expect(bindingIntent('把已绑定的米家智能台灯移动到茶几上', items, { op: 'moveItem', item: 3 })).toBeUndefined()
    expect(bindingIntent('把米家温湿度计挪到茶几上', items, { op: 'bindDevice', item: 2 })).toBeUndefined()
    expect(bindingIntent('把米家智能台灯放置到茶几上', items, { op: 'moveItem', item: 1 })).toBeUndefined()
    expect(bindingIntent('把米家智能台灯放置到茶几上', items, { op: 'bindDevice', item: 1 })).toBeUndefined()
    expect(bindingIntent('重新绑定米家智能台灯', items, { op: 'bindDevice', item: 3 })).toMatchObject({ itemId: 'mi' })
    expect(bindingIntent('加个米家设备', items)).toMatchObject({ title: '米家智能设备' })
    expect(bindingIntent('把米家智能台灯移动到茶几上', items, { op: 'moveItem', item: 1, onto: 2 })).toBeUndefined()
    expect(bindingIntent('删除米家智能台灯', items, { op: 'deleteItem', item: 1 })).toBeUndefined()
    expect(bindingIntent('取消', items, { op: 'bindDevice' })).toBeUndefined()
  })
  it('身份确认只保留关联名称，不泄露凭据、网络信息或暗示读数和执行结果', () => {
    const done = bindingSummary(items[1], false)
    expect(done).toMatch(/未接入实时读数/)
    expect(done).not.toMatch(/private|test|192\.168/)
    expect(bindingSummary(items[2], true)).not.toMatch(/private|192\.168|已开灯/)
    expect(bindingSummary(undefined)).toContain('取消')
  })
})
