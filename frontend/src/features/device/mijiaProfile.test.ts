import { describe, expect, it } from 'vitest'
import type { Item, ItemType, MijiaCloudDevice, MijiaDeviceProfile } from '../../api/client.ts'
import { bindingTargets, compatibleMijiaType, existingMijiaDevice, filterMijiaDevices, profilePlacement, validLanIp } from './mijiaQr.ts'

const catalog: ItemType = {
  key: 'mijia_desk_lamp',
  kind: 'device',
  name: '米家智能台灯',
  mount: 'floor',
  driver: 'mijia-lan',
  defaultWidth: 24,
  defaultDepth: 24,
  capabilities: [],
  capabilitiesVersion: 1,
}
const table = {
  category: '台灯',
  purpose: '桌面照明',
  bindable: true,
  bindingMode: 'control',
  mount: 'floor',
  tabletop: true,
  typeKey: catalog.key,
} satisfies MijiaDeviceProfile
const found: MijiaCloudDevice = {
  deviceId: '123',
  name: '吸顶灯',
  model: 'yeelink.light.lamp4',
  isLight: true,
  online: true,
  ip: '192.168.1.2',
  profile: table,
}
const item: Item = { id: 'ready', name: '书房灯', typeKey: catalog.key, x: 3, y: 2, rotation: 0, kind: 'device' }

describe('米家扫码和摆放', () => {
  it('识别依赖型号分类、空间规则与驱动，不能看昵称或灯具标记', () => {
    expect(compatibleMijiaType(found, catalog)).toBe(true)
    expect(compatibleMijiaType({ ...found, name: '台灯', profile: undefined }, catalog)).toBe(false)
    expect(compatibleMijiaType({ ...found, deviceId: '' }, catalog)).toBe(false)
    expect(compatibleMijiaType({ ...found, model: '' }, catalog)).toBe(false)
    expect(compatibleMijiaType({ ...found, profile: { ...table, bindable: false } }, catalog)).toBe(false)
    expect(compatibleMijiaType({ ...found, profile: { ...table, bindingMode: undefined } }, catalog)).toBe(false)
    expect(compatibleMijiaType({ ...found, profile: { ...table, bindingMode: 'identity' } }, catalog)).toBe(false)
    expect(compatibleMijiaType({ ...found, profile: { ...table, mount: 'unknown' } }, catalog)).toBe(false)
    expect(compatibleMijiaType({ ...found, profile: { ...table, tabletop: false } }, catalog)).toBe(false)
    expect(compatibleMijiaType(found, { ...catalog, mount: 'ceiling' })).toBe(false)
    expect(compatibleMijiaType(found, { ...catalog, driver: 'simulator' })).toBe(false)
    expect(compatibleMijiaType(found, { ...catalog, key: 'homekit_desk_lamp' })).toBe(false)
    expect(compatibleMijiaType(found, { ...catalog, kind: 'furniture' })).toBe(false)
    expect(compatibleMijiaType(found, undefined)).toBe(false)
  })
  it('旧灯具入口优先可控设备，通用入口保留传感器及仅识别设备', () => {
    const devices = [
      found,
      { ...found, deviceId: 'sensor', profile: { ...table, bindingMode: 'identity' as const } },
      { ...found, deviceId: 'other', profile: undefined },
    ]
    expect(filterMijiaDevices(devices, false).visible).toEqual([found])
    expect(filterMijiaDevices(devices, true).visible).toEqual(devices)
  })
  it('扫码发现仅列出未绑定、同类型的设备，不覆盖既有或部分绑定的物品', () => {
    const rows: Item[] = [
      item,
      { ...item, id: 'simulated', typeKey: 'lamp' },
      { ...item, id: 'old', attrs: { binding: { deviceId: '123' } } },
      { ...item, id: 'partial', attrs: { binding: { model: 'old' } } },
      { ...item, id: 'other', attrs: { bound: true } },
      { ...item, id: 'fake', kind: 'furniture' },
    ]
    expect(bindingTargets(rows, found, catalog)).toEqual([item])
    expect(bindingTargets(rows, found, catalog, 'old')).toEqual([rows[2]])
    expect(bindingTargets(rows, { ...found, deviceId: '456' }, catalog, 'old')).toEqual([])
    expect(bindingTargets(rows, found, catalog, 'partial')).toEqual([])
    expect(bindingTargets(rows, found, { ...catalog, driver: 'simulator' })).toEqual([])
    expect(bindingTargets(rows, { ...found, profile: undefined }, catalog)).toEqual([])
    expect(bindingTargets(rows, undefined, catalog)).toEqual([])
  })
  it('同一设备只认米家实例，旧模拟器或家具上的同名属性不会占用扫码结果', () => {
    const bound = { ...item, attrs: { binding: { deviceId: found.deviceId } } }
    const old = [{ ...bound, typeKey: 'desk_lamp' }, { ...bound, kind: 'furniture' as const }]
    expect(existingMijiaDevice(old, found)).toBeUndefined()
    expect(existingMijiaDevice([...old, bound], found)).toBe(bound)
    expect(existingMijiaDevice([bound], found, bound.id)).toBeUndefined()
    const sensor = { ...bound, typeKey: 'mijia_sensor_th' }
    expect(existingMijiaDevice([sensor], found)).toBe(sensor)
    expect(existingMijiaDevice([item], { ...found, deviceId: '' })).toBeUndefined()
  })
  it('区分桌面、落地、吸顶和墙装，未知型号不猜', () => {
    expect(profilePlacement(table)).toMatch(/地面.*桌/)
    expect(profilePlacement({ ...table, tabletop: false })).toMatch(/落地|地面/)
    expect(profilePlacement({ ...table, tabletop: false, mount: 'wall' })).toMatch(/挂墙|墙面/)
    expect(profilePlacement({ ...table, typeKey: 'door_sensor', tabletop: false, mount: 'wall' })).toMatch(/门框/)
    expect(profilePlacement({ ...table, tabletop: false, mount: 'ceiling' })).toMatch(/吸顶|天花板/)
    expect(profilePlacement(undefined)).toMatch(/未知|待核对/)
    expect(profilePlacement({ ...table, mount: 'unknown' })).toMatch(/未知|待核对/)
  })
  it.each(['192.168.0.2', '10.0.0.4', '172.16.2.4', '172.31.2.3'])('可补充内网地址 %s', (ip) =>
    expect(validLanIp(ip)).toBe(true),
  )
  it.each([
    '',
    '192.168.1',
    '192.168.1.256',
    '10.00.0.004',
    'localhost',
    '::1',
    'example.com',
    '127.0.0.1',
    '169.254.169.254',
    '172.15.2.4',
    '172.32.2.3',
    '8.8.8.8',
    '10.1.1.1:8000',
  ])('不接受含糊或外部地址 %s', (ip) => expect(validLanIp(ip)).toBe(false))
})
