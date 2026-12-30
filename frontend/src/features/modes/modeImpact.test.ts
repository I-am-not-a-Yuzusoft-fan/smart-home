import { describe, expect, it } from 'vitest'
import type { Item, ItemType, Mode, ModeNode } from '../../api/client.ts'
import { impactOf, isHouseholdDeparture } from './modeImpact.ts'

const lamp = { id: 'i', typeKey: 'light', roomName: '书房', name: '阅读灯' } as Item
const light = { key: 'light', capabilities: [{ key: 'power', name: '电源', type: 'bool', writable: true }] } as ItemType
const action: ModeNode = { type: 'action', nodeId: 'a', itemId: lamp.id, capability: 'power', value: false }
const make = (steps: ModeNode[]) => ({ id: 'normal', name: '学习', definition: { steps } }) as Mode

describe('场景预览', () => {
  it('离家按内置编号和自定义名称识别，普通场景不发送离家确认', () => {
    expect(isHouseholdDeparture({ id: '00000000-0000-4000-8000-000000000502', name: '改名' })).toBe(true)
    expect(isHouseholdDeparture({ id: 'custom', name: '全家离家' })).toBe(true)
    expect(isHouseholdDeparture(make([]))).toBe(false)
  })
  it('两个条件分支均为可能影响，跳过停用分支，保留延时提示与目标', () => {
    const mode = make([
      { type: 'delay', nodeId: 'wait', ms: 60000 },
      { type: 'choose', nodeId: 'branch', then: [action], else: [{ ...action, value: true }] },
      { type: 'choose', nodeId: 'off', enabled: false, then: [action] },
    ])
    const list = impactOf(mode, [lamp], new Map([[light.key, light]]))
    expect(list.map((row) => row.conditional)).toEqual([false, true, true])
    expect(list[0].description).toContain('60 秒')
    expect(list[1].description).toMatch(/书房.*阅读灯.*电源.*关/)
    expect(list[2].description).toMatch(/电源.*开/)
  })
  it('未知目标与门锁不可用，不以可执行预览展示', () => {
    const mode = make([action])
    expect(impactOf(mode, [], new Map())[0].blocked).toBe(true)
    expect(impactOf(mode, [{ ...lamp, typeKey: 'smart_lock' }], new Map())[0].blocked).toBe(true)
  })
})
