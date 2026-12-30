import { describe, expect, it, vi } from 'vitest'
import { ApiError, type CommandInput, type Item, type ItemType, type Mode, type ModeNode, type SessionUser } from '../../api/client.ts'
import { canRunWhole, closeLamp, individualLamps, lampIssue, occupiedRooms, readLamp } from './departure.ts'
import { withDeviceCommand } from '../control/pending.ts'

const user: SessionUser = { id: 'u', username: 'u', displayName: '用户', role: 'member', householdId: 'h' }
const lamp: Item = { id: 'light', typeKey: 'lamp', kind: 'device', roomHash: 'r1', roomName: '卧室', name: '床头灯', x: 1, y: 1, rotation: 0 }
const other = { ...lamp, id: 'light2', roomHash: 'r2', roomName: '客厅' }
const type = { key: 'lamp', builtin: true, driver: 'simulator', capabilities: [{ key: 'on', writable: true, type: 'bool' }] } as ItemType
const types = new Map([['lamp', type]])
const step: ModeNode = { type: 'action', nodeId: 'a', itemId: lamp.id, capability: 'on', value: false }
const step2: ModeNode = { ...step, nodeId: 'b', itemId: other.id }
const delay: ModeNode = { type: 'delay', nodeId: 'c', ms: 1000 }
const timestamp = '2026-12-30T00:00:00.123456Z'
const plan = (steps: ModeNode[]): Mode => ({
  id: 'mode', name: '全家离家', enabled: true, runMode: 'single', createdAt: timestamp, updatedAt: timestamp,
  definition: { version: 1, defaults: { continueOnError: true }, steps },
})
const mode = plan([step, step2])
const states = { 'light:on': { itemId: lamp.id, capabilityKey: 'on', source: 'manual', ts: timestamp, value: true } }

function fixture() {
  const request = {
    user, mode, types, presence: 'others' as const, choice: { lamp, timestamp, at: Date.now() },
    current: () => ({ connected: true, states }),
  }
  const send = vi.fn(async (_: string, cmd: CommandInput) => ({ status: 'ok' as const, requestId: cmd.requestId, value: cmd.value }))
  const service = { getMode: async () => mode, listItems: async () => [lamp, other], readSafety: async () => ({ holds: [] }), sendItemCommand: send }
  return { request, service, send }
}

describe('离家逐项确认', () => {
  it('同一台灯已有列表或详情操作时，离家入口不得追加关灯命令', async () => {
    const { request, service, send } = fixture()
    await withDeviceCommand(lamp.id, '开关', async () => {
      const result = await closeLamp(request, service)
      expect(result.message).toContain('未下发')
    })
    expect(send).not.toHaveBeenCalled()
  })
  it('完整场景按动作逐项确认，等待不算动作，未知、有人或未确认时不运行', () => {
    const effects = [{}, { delay: true }, {}]
    expect(canRunWhole('unknown', [], effects, [0, 2])).toBe(false)
    expect(canRunWhole('others', [], effects, [0, 2])).toBe(false)
    expect(canRunWhole('empty', [lamp], effects, [0, 2])).toBe(false)
    expect(canRunWhole('empty', [], effects, [0])).toBe(false)
    expect(canRunWhole('empty', [], [{ blocked: true }], [0])).toBe(false)
    expect(canRunWhole('empty', [], effects, [0, 2])).toBe(true)
  })
  it('只拆能独立关灯的步骤，保留等待、前提、失败依赖与条件分支', () => {
    const check = (m: Mode) => individualLamps(m, [lamp, other], types)
    expect(check(mode)).toEqual([lamp, other])
    expect(check(plan([step, delay, step2]))).toEqual([lamp])
    expect(check(plan([{ ...step, continueOnError: false }, step2]))).toEqual([lamp])
    expect(check(plan([step, { type: 'choose', nodeId: 'choice', then: [step], else: [step2] }]))).toEqual([])
    expect(check({ ...mode, definition: { ...mode.definition, guard: { all: [] } } })).toEqual([])
    expect(check({ ...mode, name: '起床' })).toEqual([])
  })
  it('排除未分配、已绑定、维护中、非标准模板及真机', () => {
    for (const patch of [{ roomHash: '' }, { attrs: { binding: {} } }, { attrs: { bound: true } }, { status: 'maintenance' as const }]) {
      expect(individualLamps(mode, [{ ...lamp, ...patch }], types)).toEqual([])
    }
    for (const patch of [{ builtin: false }, { driver: 'homekit-lan' }]) {
      expect(individualLamps(mode, [lamp], new Map([['lamp', { ...type, ...patch }]]))).toEqual([])
    }
  })
  it('有人提示只阻止该房间，缺少读数与授权也不开放', () => {
    const sensor = { ...lamp, id: 'pir' }
    const now = Date.now()
    const occupied = occupiedRooms([sensor], { 'pir:occupied': { itemId: 'pir', capabilityKey: 'occupied', source: 'device', value: true, ts: new Date(now).toISOString() } }, now)
    expect(lampIssue(lamp, user, states, occupied, now)).toContain('占用')
    expect(lampIssue(lamp, user, states, [{ ...sensor, roomHash: 'else' }], now)).toBe('')
    expect(lampIssue(lamp, user, {}, [], now)).toContain('未知')
    expect(lampIssue(lamp, { ...user, policy: { restricted: true, grants: [] } }, states, [], now)).toContain('无权')
  })
  it('一项确认仅发送一次，原样传递版本时间和房间', async () => {
    const { service, request, send } = fixture()
    expect((await closeLamp(request, service)).message).toContain('收到关灯回执')
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith('light', { value: false, capabilityKey: 'on', requestId: expect.any(String), departureRoomHash: 'r1', expectedUpdatedAt: timestamp })
  })
  it('保护、接管、过热、状态变化、换房、过期、断开和人未核实均停止', async () => {
    const { service, request, send } = fixture()
    const hold = { capabilityKey: 'on', mine: true, until: new Date(Date.now() + 60_000).toISOString() }
    for (const patch of [{ holds: [hold] }, { manualOverrides: [hold] }, { overheated: true }, { inProgress: true }]) {
      await closeLamp(request, { ...service, readSafety: async () => ({ holds: [], ...patch }) })
    }
    await closeLamp(request, { ...service, listItems: async () => [{ ...lamp, roomHash: 'else' }] })
    await closeLamp(request, { ...service, getMode: async () => ({ ...mode, updatedAt: 'changed' }) })
    await closeLamp({ ...request, presence: 'unknown' }, service)
    await closeLamp({ ...request, current: () => ({ states, connected: false }) }, service)
    await closeLamp({ ...request, choice: { ...request.choice, timestamp: 'changed' } }, service)
    await closeLamp({ ...request, choice: { ...request.choice, at: Date.now() - 60_001 } }, service)
    expect(send).not.toHaveBeenCalled()
  })
  it('断线只提供回读，明确拒绝显示原因，均不会自动重发', async () => {
    const { service, request, send } = fixture()
    send.mockRejectedValueOnce(new Error('网络断开'))
    expect((await closeLamp(request, service)).uncertain).toBe(true)
    const read = await readLamp(lamp.id, async () => [{ itemId: lamp.id, capabilityKey: 'on', value: false, updatedAt: timestamp, source: 'manual' }])
    expect(read.message).toContain('记录为关闭')
    expect(read.uncertain).toBe(true)
    expect(send).toHaveBeenCalledTimes(1)
    send.mockRejectedValueOnce(new ApiError(409, 'CONFLICT', '设备已换房'))
    expect((await closeLamp(request, service)).message).toContain('设备已换房')
    expect(send).toHaveBeenCalledTimes(2)
  })
})
