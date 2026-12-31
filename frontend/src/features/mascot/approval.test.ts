import { describe, expect, it } from 'vitest'
import type { ButlerParseResult } from '../../api/client.ts'
import { reviewActions, blockedReason, transcript, closePending } from './approval.ts'

const now = 1000
const plan = {
  status: 'confirm',
  confirmationToken: 'once',
  actions: [{ itemId: 'lamp', capabilityKey: 'power', value: true }],
} as ButlerParseResult
const states = { 'lamp:power': { itemId: 'lamp', capabilityKey: 'power', value: false, source: 'manual', ts: 't1' } }
const preview = reviewActions(plan, states)

describe('管家确认', () => {
  it('下一句只取代未决卡片，不篡改历史对话、画布回执或已执行的操作', () => {
    const messages = [
      { parseResult: { ...plan, status: 'answer' as const }, text: '已移动书房台灯' },
      { parseResult: { ...plan, status: 'clarify' as const }, text: '请问你指哪里？' },
      { parseResult: { ...plan, status: 'rejected' as const }, text: '放不下' },
      { parseResult: plan, executed: true, outcome: '已执行' },
      { parseResult: plan, cancelled: true, outcome: '未执行' },
    ]
    const pending = [
      { parseResult: plan },
      { parseResult: { ...plan, status: 'clarify' as const, clarifyOptions: [{ itemId: '1', itemName: '灯' }] } },
    ]
    const next = closePending([...messages, ...pending], '已收回这次请求。')
    expect(next.slice(0, messages.length)).toEqual(messages)
    for (const item of next.slice(messages.length)) {
      expect(item).toMatchObject({ cancelled: true, outcome: '已收回这次请求。' })
    }
    expect(closePending(next, '已由新指令替代。')).toEqual(next)
  })
  it('确认仅限未过期原计划，断开或家庭成员操作过即失效', () => {
    expect(blockedReason(plan, preview, states, true, now)).toBe('')
    expect(blockedReason(plan, preview, states, false, now)).toContain('同步')
    expect(blockedReason(plan, preview, states, true, 300000)).toContain('过期')
    expect(blockedReason(plan, preview, {}, true, now)).toContain('变化')
    const changed = { 'lamp:power': { ...states['lamp:power'], ts: 't2' } }
    expect(blockedReason(plan, preview, changed, true, now)).toContain('变化')
    expect(
      blockedReason({ ...plan, actions: [{ ...plan.actions[0], value: false }] }, preview, states, true, now),
    ).toContain('变化')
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
