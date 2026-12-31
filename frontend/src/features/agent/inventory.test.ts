import { describe, expect, it } from 'vitest'
import { matchesInventory, observationGaps } from './inventory.ts'
import { toggleGrant } from './AgentPermissions.tsx'
import { itemPosition, minuteText, type AgentItem, type Tools } from './client.ts'

const lamp: AgentItem = {
  id: 'fixture', name: '阅读灯', kind: 'device', typeKey: 'lamp', typeName: '床头灯',
  room: '书房', roomHash: '', x: 1, y: 2, status: 'normal', on: null, updated: null,
  due: false, done: false, lamp: true, memo: { muted: false, note: '换灯泡', minute: null, target: null },
}
const grants: Tools = {
  dot: false, control: false, physical: false, schedule: false, import:false,
  enabled: true, memory: true, inventory: true, lights: true, reminders: true, learn: true, trace: true,
}

describe('私人记忆', () => {
  it('同名灯可按图上坐标和短编号核对，不额外展示完整编号或备注', () => {
    const first = { ...lamp, id: 'abcd1111-1111-1111-1111-111111111111' }
    const second = { ...lamp, id: 'dcba2222-2222-2222-2222-222222222222', x: 30.125 }
    expect(itemPosition(first)).toContain('X 1，Y 2 · 编号 abcd1111')
    expect(itemPosition(second)).toContain('X 30.13，Y 2 · 编号 dcba2222')
    expect(itemPosition(second)).not.toContain(second.id)
    expect(itemPosition(second)).not.toContain(lamp.memo.note)
  })
  it('在授权清单本地匹配物品、备注和开关次数问题', () => {
    expect(matchesInventory(lamp, '请问书房阅读灯过去半小时开了几次？')).toBe(true)
    expect(matchesInventory(lamp, '查看床头灯的状态')).toBe(true)
    expect(matchesInventory(lamp, '灯泡')).toBe(true)
    expect(matchesInventory(lamp, '请问书房阅读灯在哪里？')).toBe(true)
    expect(matchesInventory(lamp, '查看阅读灯的坐标')).toBe(true)
    expect(matchesInventory(lamp, '关掉所有灯')).toBe(false)
  })
  it('区分没有采样、无前序值、无效记录和截断', () => {
    const full = { samples: 1, invalidSamples: 0, historyLimited: false, missingBaseline: false }
    expect(observationGaps(full)).toEqual([])
    expect(observationGaps({ ...full, samples: 0 })[0]).toContain('无法判断')
    expect(observationGaps({ ...full, missingBaseline: true })[0]).toContain('首条记录')
    const limited = observationGaps({ ...full, invalidSamples: 2, historyLimited: true, missingBaseline: true })
    expect(limited).toHaveLength(2)
    expect(limited[0]).toContain('501')
    expect(limited[1]).toContain('2 条')
  })
  it('撤权连带关闭相依工具，再授权必须重新勾选', () => {
    expect(toggleGrant({...grants,dot:true,schedule:true},'dot',false).schedule).toBe(false)
    const revoked = toggleGrant(grants, 'inventory', false)
    expect(revoked).toEqual({ ...grants, inventory: false, memory: false, lights: false, reminders: false, learn: false })
    expect(toggleGrant(revoked, 'inventory', true).lights).toBe(false)
    expect(toggleGrant(grants, 'memory', false).learn).toBe(true)
    expect(toggleGrant(grants, 'enabled', false)).toEqual({ ...grants, enabled: false })
  })
  it('按住宅分钟展示午夜时间', () => {
    expect(minuteText(0)).toBe('00:00')
    expect(minuteText(1439)).toBe('23:59')
    expect(minuteText(null)).toBe('')
  })
})
