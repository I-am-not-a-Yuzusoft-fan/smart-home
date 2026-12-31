import { afterEach, describe, expect, it, vi } from 'vitest'
import { DoorOpen, Radar, Sun, Thermometer } from 'lucide-react'
import { resolveItemIcon } from '../../lib/icons.tsx'
import { placeMijiaDevice, type ItemType, type MijiaCloudDevice, type Plan, type Wall } from '../../api/client.ts'
import { fetchApi, startPlanSession } from '../../api/planSession.ts'
import { mijiaSensorBase } from './mijiaIdentity.ts'
import {
  buildMijiaPlacement,
  describeMijiaPlacement,
  draftAtDrop,
  resolveScannedType,
  type MijiaDiscovery,
} from './mijiaPlacement.ts'
import { isTableLamp, isTableObject } from '../plan/tabletop.ts'

const wall: Wall = { id: 'a', aId: 'c1', bId: 'c2', ax: 0, ay: 0, bx: 400, by: 0, arcExtent: 0, thickness: 10 }
const type = (key: string): ItemType => ({
  kind: 'device',
  key,
  mount: 'floor',
  name: '温湿度传感器',
  defaultWidth: 8,
  defaultDepth: 8,
  driver: 'simulator',
  capabilities: [{ key: 'turn_on', name: '开关', writable: true, history: true, type: 'bool' }],
  capabilitiesVersion: 1,
})
const scene: MijiaDiscovery = {
  items: [],
  types: new Map(['sensor_th', 'sensor_lux', 'door_sensor', 'sensor_pir'].map((k) => [k, type(k)])),
  plan: { walls: [wall], openings: [], rooms: [] } as unknown as Plan,
  scale: 1,
  busy: false,
  point: { x: 242, y: 12 },
  current: () => true,
  onComplete: async () => {},
}
function scan(key = 'sensor_th', mount: 'floor' | 'wall' = 'floor'): MijiaCloudDevice {
  return {
    deviceId: 'foyer',
    model: 'sensor-test',
    ip: '',
    name: '客厅台灯',
    isLight: true,
    online: true,
    profile: {
      typeKey: key,
      bindingMode: 'identity',
      tabletop: mount === 'floor',
      mount,
      category: '温湿度传感器',
      purpose: '识别',
      bindable: true,
    },
  }
}

afterEach(() => vi.restoreAllMocks())

describe('扫码后按实际型号添加物品', () => {
  it.each(['sensor_th', 'sensor_lux', 'sensor_pir', 'door_sensor'])('使用 %s 分类图标，不继承模拟状态或驱动', (key) => {
    const wallMounted = key === 'door_sensor' || key === 'sensor_pir'
    const device = scan(key, wallMounted ? 'wall' : 'floor')
    const placedType = resolveScannedType(scene, device)!
    expect(mijiaSensorBase(placedType.key)).toBe(key)
    expect(resolveItemIcon('sensor', placedType.key, 'device')).toBe(
      { sensor_th: Thermometer, sensor_lux: Sun, sensor_pir: Radar, door_sensor: DoorOpen }[key],
    )
    expect(placedType.capabilities).toEqual([])
    expect(placedType.driver).toBeUndefined()
    expect(isTableObject(placedType.key)).toBe(!wallMounted)
    expect(isTableLamp(placedType.key)).toBe(false)
    expect(scene.types.get(key)?.driver).toBe('simulator')
    const draft = draftAtDrop(scene, placedType)!
    const payload = buildMijiaPlacement('s', device, draft, '192.168.3.21')
    expect(payload).toEqual({
      sessionId: 's',
      deviceId: 'foyer',
      name: '米家温湿度传感器',
      x: 242,
      y: wallMounted ? 0 : 12,
      ...(wallMounted ? { wallId: 'a', wallOffset: 242 } : { rotation: 0 }),
    })
    expect(payload).not.toHaveProperty('ip')
    expect(payload).not.toHaveProperty('typeKey')
  })
  it('确认前直观区分书房桌面、地面和墙面，用实际桌面角度判断落点', () => {
    const d: MijiaDiscovery = {
      ...scene,
      point: { x: 200, y: 255 },
      items: [{ id: 'd', name: '书桌', x: 200, y: 200, rotation: 90, typeKey: 'desk', kind: 'furniture' }],
      types: new Map(scene.types).set('desk', {
        ...type('desk'),
        kind: 'furniture',
        defaultWidth: 140,
        defaultDepth: 70,
      }),
      plan: {
        ...scene.plan,
        rooms: [
          {
            name: '书房',
            hash: 'r',
            areaM2: 16,
            ring: [
              { x: 0, y: 0 },
              { x: 400, y: 0 },
              { x: 400, y: 400 },
              { x: 0, y: 400 },
            ],
          },
        ],
      },
    }
    const t = resolveScannedType(d, scan())!
    const onDesk = draftAtDrop(d, t)!.placement
    expect(describeMijiaPlacement(d, onDesk)).toContain('书房 · 「书桌」桌面')
    const offDesk = draftAtDrop({ ...d, point: { x: 255, y: 200 } }, t)!.placement
    expect(describeMijiaPlacement(d, offDesk)).toContain('书房 · 地面')
    const wallDraft = draftAtDrop(scene, resolveScannedType(scene, scan('door_sensor', 'wall'))!)!
    expect(describeMijiaPlacement(scene, wallDraft.placement)).toContain('墙面')
  })
  it('不接受未知类别、错配安装方式、替换模拟器或跨任务目标', () => {
    expect(resolveScannedType({ ...scene, itemId: 'sim' }, scan())).toBeUndefined()
    expect(resolveScannedType({ ...scene, typeKey: 'sensor_lux' }, scan())).toBeUndefined()
    expect(resolveScannedType({ ...scene, typeKey: 'mijia_sensor_th' }, scan())).toBeDefined()
    expect(resolveScannedType(scene, scan('sensor_th', 'wall'))).toBeUndefined()
    expect(resolveScannedType(scene, scan('door_sensor', 'floor'))).toBeUndefined()
    expect(resolveScannedType(scene, scan('mijia_custom'))).toBeUndefined()
    expect(mijiaSensorBase('sensor_th')).toBeUndefined()
    expect(mijiaSensorBase('mijia_random')).toBeUndefined()
    const draft = draftAtDrop(scene, resolveScannedType(scene, scan())!)!
    expect(buildMijiaPlacement('s', scan('sensor_lux'), draft, '')).toBeUndefined()
    expect(buildMijiaPlacement('s', scan(), { ...draft, name: ' ' }, '')).toBeUndefined()
    expect(
      buildMijiaPlacement('s', scan(), { ...draft, placement: { ...draft.placement, blocked: '挡门' } }, ''),
    ).toBeUndefined()
    expect(buildMijiaPlacement('s', scan(), { ...draft, placement: { ...draft.placement, x: -1 } }, '')).toBeUndefined()
  })
  it('拖放墙面设备离墙太远时保留扫码结果，不提交错误位置', () => {
    const device = scan('door_sensor', 'wall')
    const draft = draftAtDrop({ ...scene, point: { x: 200, y: 180 } }, resolveScannedType(scene, device)!)!
    expect(draft.placement.blocked).toMatch(/墙/)
    expect(buildMijiaPlacement('s', device, draft, '')).toBeUndefined()
  })
  it('灯具要求可用地址，扫码返回有效 IP 时不再补写地址', () => {
    const key = 'mijia_desk_lamp'
    const d = { ...scene, types: new Map([[key, { ...type(key), driver: 'mijia-lan' }]]) }
    const device = scan(key)
    device.profile!.bindingMode = 'control'
    const draft = draftAtDrop(d, resolveScannedType(d, device)!)!
    expect(buildMijiaPlacement('s', device, draft, '')).toBeUndefined()
    expect(buildMijiaPlacement('s', device, draft, '192.168.1.2')?.ip).toBe('192.168.1.2')
    expect(buildMijiaPlacement('s', { ...device, ip: '192.168.2.8' }, draft, '192.168.1.2')).not.toHaveProperty('ip')
    expect(buildMijiaPlacement('s', { ...device, ip: '0.0.0.0' }, draft, '')).toBeUndefined()
    expect(buildMijiaPlacement('s', { ...device, ip: '0.0.0.0' }, draft, '192.168.1.2')?.ip).toBe('192.168.1.2')
  })
  it('扫描和落点草稿不发请求，明确确认后只提交一次，并带页面版本检查', async () => {
    const http = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response('{}', { headers: { 'X-Plan-Revision': 'my-rev' } }))
    const end = startPlanSession(vi.fn(), vi.fn())
    try {
      await fetchApi('/api/plan', {})
      http.mockClear()
      const draft = draftAtDrop(scene, resolveScannedType(scene, scan())!)!
      const input = buildMijiaPlacement('s', scan(), draft, '')!
      expect(http).not.toHaveBeenCalled()
      await placeMijiaDevice(input)
      expect(http).toHaveBeenCalledTimes(1)
      const call = http.mock.calls[0]
      expect(call[0]).toBe('/api/mijia/placements')
      expect(new Headers(call[1]?.headers).get('X-Plan-Revision')).toBe('my-rev')
      expect(JSON.parse(String(call[1]?.body))).toEqual(input)
    } finally {
      end()
    }
  })
  it('排队时户型版本已变化，取消第二次落图，避免并发重复绑定', async () => {
    let revision = 0
    const http = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response('{}', {
          headers: { 'X-Plan-Revision': 'revision-' + ++revision },
        }),
    )
    const end = startPlanSession(vi.fn(), vi.fn())
    try {
      await fetchApi('/api/plan', {})
      http.mockClear()
      const input = buildMijiaPlacement('s', scan(), draftAtDrop(scene, resolveScannedType(scene, scan())!)!, '')!
      const results = await Promise.allSettled([placeMijiaDevice(input), placeMijiaDevice(input)])
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected'])
      expect(http).toHaveBeenCalledTimes(1)
    } finally {
      end()
    }
  })
})
