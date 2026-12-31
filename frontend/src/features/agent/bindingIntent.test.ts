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
