import { describe, expect, it } from 'vitest'
import type { ButlerParseResult } from '../../api/client.ts'
import { reviewActions, blockedReason, transcript } from './approval.ts'

const now = 1000
const plan = {
  status: 'confirm', confirmationToken: 'once',
  actions: [{ itemId: 'lamp', capabilityKey: 'power', value: true }],
} as ButlerParseResult
const states = { 'lamp:power': { itemId: 'lamp', capabilityKey: 'power', value: false, source: 'manual', ts: 't1' } }
const preview = reviewActions(plan, states)

describe('管家确认', () => {
  it('确认仅限未过期原计划，断开或家庭成员操作过即失效', () => {
    expect(blockedReason(plan, preview, states, true, now)).toBe('')
    expect(blockedReason(plan, preview, states, false, now)).toContain('同步')
    expect(blockedReason(plan, preview, states, true, 300000)).toContain('过期')
    expect(blockedReason(plan, preview, {}, true, now)).toContain('变化')
    const changed = { 'lamp:power': { ...states['lamp:power'], ts: 't2' } }
    expect(blockedReason(plan, preview, changed, true, now)).toContain('变化')
    expect(blockedReason({ ...plan, actions: [{ ...plan.actions[0], value: false }] }, preview, states, true, now)).toContain('变化')
  })
  it('没有票据或是清空指令都不会下发', () => {
    expect(blockedReason({ ...plan, confirmationToken: '' }, preview, states, true, now)).toBeTruthy()
    const remove = { token: 'remove', target: 'everything', count: 1 }
    expect(blockedReason({ ...plan, dangerousOperation: remove }, preview, states, true, now)).toBeTruthy()
  })
  it('存档仅包含展示文字，敏感确认票据、设备 ID 与可执行计划不会写入会话存储', () => {
    const message = { id: 'a', text: '测试', role: 'assistant' as const, createdAt: now, parseResult: plan, preview }
    expect(transcript([message])).toEqual([{ id: 'a', text: '测试', role: 'assistant', createdAt: now }])
  })
})
