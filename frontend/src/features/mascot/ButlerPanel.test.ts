import { describe, expect, it } from 'vitest'
import type { ButlerParseResult } from '../../api/client'
import { rejectAction } from './ButlerPanel'
import { closePending } from './approval'
import { contextTurns, safeLines } from './sessionChat'

const card = {
  id: 'pending',
  createdAt: 2,
  role: 'assistant' as const,
  text: '确认打开书房台灯吗？',
  parseResult: {
    status: 'confirm',
    confirmationToken: 'test-ticket',
    actions: [{ itemId: 'test-device', capabilityKey: 'on', value: true }],
  } as ButlerParseResult,
}

describe('智能助手的手动拒绝', () => {
  it('拒绝后即使又发消息或恢复会话，也能看见未执行的结果，不带控制票据', () => {
    const messages = rejectAction([{ id: 'question', createdAt: 1, role: 'user', text: '打开书房台灯' }, card], card.id)
    expect(messages[1]).toMatchObject({ cancelled: true, outcome: expect.stringContaining('未执行') })
    const next = closePending(messages, '由新请求替代')
    const saved = safeLines(next)
    expect(JSON.stringify(saved)).not.toMatch(/test-ticket|test-device|由新请求替代/)
    for (const history of [messages, next, saved]) {
      const turns = contextTurns(history)
      expect(turns).toHaveLength(1)
      expect(turns[0].assistant).toMatch(/拒绝.*未执行/)
    }
  })

  it('旧事件不能覆盖已执行、已失效或其他卡片的回执', () => {
    for (const message of [
      { ...card, executed: true, outcome: '已执行' },
      { ...card, cancelled: true, outcome: '确认已过期' },
      { ...card, id: 'another' },
    ])
      expect(rejectAction([message], card.id)).toEqual([message])
  })
})
