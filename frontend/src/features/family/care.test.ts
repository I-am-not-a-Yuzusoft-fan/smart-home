import { describe, expect, it, vi } from 'vitest'
import type { Item, ItemType, SessionUser } from '../../api/client.ts'
import { nightLight, nightRoute, protectRoom, roomTargets } from './care.ts'

const lamp = { id: '1', roomHash: 'room', roomName: '卧室', typeKey: 'lamp', name: '小灯', kind: 'device' } as Item
const light = { key: 'lamp', driver: 'simulator', capabilities: [
  { key: 'brightness', type: 'number', writable: true, min: 0, max: 100, step: 1 },
  { key: 'color_temp', type: 'number', writable: true, min: 2700, max: 6500, step: 100 },
  { key: 'on', type: 'bool', writable: true },
] } as ItemType
const user = { id: '1', householdId: 'h', role: 'admin' } as SessionUser

describe('休息保护与夜起路线', () => {
  it('无机身低亮能力或真机均不套用仿真路线', () => {
    expect(nightLight(lamp, { ...light, driver: 'homekit-lan' })).toBe(false)
    expect(nightLight(lamp, { ...light, capabilities: light.capabilities.slice(1) })).toBe(false)
    expect(nightLight(lamp, light)).toBe(true)
  })
  it('已开灯不调暗，低亮先于开启，无自动关灯，不立即执行场景', () => {
    const input = nightRoute('走廊', [lamp], new Map([[light.key, light]]))
    const first = input.definition.steps[0]
    expect(first.when?.all?.[0]).toMatchObject({ itemId: '1', capability: 'on', value: false })
    expect(first.then?.map((step) => [step.capability, step.value])).toEqual([
      ['brightness', 8], ['color_temp', 2700], ['on', true],
    ])
  })
  it('排除门锁、插座及其他房间，已有他人保护则跳过，已中止的操作不继续写入', async () => {
    const items = [lamp, { ...lamp, id: '2', typeKey: 'smart_lock' }, { ...lamp, id: '3', roomHash: 'other' }]
    const targets = roomTargets(user, items, new Map([[light.key, light], ['smart_lock', light]]), 'room')
    expect(targets.map((it) => it.item.id)).toEqual(['1'])
    const read = vi.fn().mockResolvedValue({ holds: [{ capabilityKey: 'on', mine: false, until: '2099-01-01T00:00:00Z' }] })
    const controller = new AbortController()
    const write = vi.fn().mockImplementation(() => { controller.abort(); return { holds: [] } })
    const results = await protectRoom(targets, 60, controller.signal, read, write)
    expect(write).toHaveBeenCalledOnce()
    expect(write).toHaveBeenCalledWith('1', { minutes: 60, capabilityKey: 'brightness' })
    expect(results[0]).toContain('停止')
  })
})
