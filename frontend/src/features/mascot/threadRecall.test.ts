import { describe, expect, it } from 'vitest'
import { contextTurns, recentTurns, type SessionLine } from './sessionChat.ts'
import {
  appendDot,
  decodeDotHistory,
  dotText,
  rememberDot,
  rememberDotTurn,
  dotTurns,
  historyCost,
  historicalText,
  maxHistoryTurns,
  trimDot,
} from './threadRecall.ts'

const line = (role: 'user' | 'assistant', text: string): SessionLine => ({ id: text, role, text, createdAt: 1 })
const exchange = (prompt: string, reply: string) => [line('user', prompt), line('assistant', reply)]
const four = (h: string[], prompt: string) => dotTurns(h, prompt, 313)
const chat = Array.from({ length: 7 }, (_, i) => '用户 问题' + i + '\n助手 答复' + i)
describe('当前会话的有限检索', () => {
  it('从旧版恢复 1536 轮时保留完整问答，舍弃已经没有对应可见问题的记录', () => {
    const turns = Array.from({ length: 1536 }, (_, i) => String(i).padStart(4, '0'))
    const messages = turns.flatMap((n) => [{ text: '点点' + n, user: true }, { text: '回答' + n }])
    const history = turns.map((n) => '用户 点点' + n + ' 助手 回答' + n)
    const saved = dotText({ messages, history })
    expect(dotTurns(saved.history, '长窗口', 868928)).toEqual(history)
    expect(dotText(saved).history).toEqual(history)
    const orphan = '用户 窗口外的旧提问\n助手 未核实的旧答复'
    expect(dotText({ messages, history: [orphan, ...history] }).history).toEqual(history)
    expect(dotText({ messages: [], history: [orphan] }).history).toEqual([])
  })

  it('同一句提问重复出现时，私密消息不能拿另一轮相同的文字恢复外发', () => {
    let d = dotText(undefined)
    d = appendDot(d, { user: true, text: '它呢' })
    d = rememberDotTurn(d, '用户 它呢\n助手 普通答复')
    d = appendDot(d, { text: '普通答复' })
    d = appendDot(d, { user: true, text: '它呢', sensitive: true })
    d = rememberDotTurn(d, '用户 它呢\n助手 私密答复')
    expect(dotTurns(d.history, '继续')).toEqual(['用户 它呢\n助手 普通答复'])
    expect(JSON.stringify(dotText(d))).not.toContain('私密答复')
  })

  it('缺失或错位的旧关联不能指向另一条可见消息', () => {
    const messages = [{ text: '它呢', user: true }, { text: '普通答复' }]
    const duplicate = ['用户 它呢\n助手 历史答复', '用户 它呢\n助手 普通答复']
    expect(dotText({ messages, history: duplicate }).history).toEqual([])
    const unrelated = '用户 上个话题\n助手 旧答复'
    expect(dotText({ messages, history: [unrelated], historyRows: [0] }).history).toEqual([])
    expect(rememberDotTurn(dotText({ messages }), unrelated).history).toEqual([])
  })

  it('多次缩减同名提问时，每条回执随所属提问一起保留或舍弃', () => {
    let data = dotText(undefined)
    for (const topic of ['旧任务', '另一个任务', '当前任务']) {
      data = appendDot(data, { user: true, text: '它呢' })
      data = rememberDotTurn(data, '用户 它呢\n助手 ' + topic)
      data = appendDot(data, { text: topic })
      data = appendDot(data, { text: topic + ' 已暂停' })
      data = rememberDotTurn(data, '确认结果 ' + topic + ' 已暂停')
    }
    const first = dotText(trimDot(data, 1))
    expect(first.history).toHaveLength(4)
    const last = dotText(trimDot(first, 5))
    expect(last.history).toEqual(['用户 它呢\n助手 当前任务', '确认结果 当前任务 已暂停'])
    expect(dotText(last).history).toEqual(last.history)
  })

  it('在消息上限滚动时，尚未刷新也不能携带已移出的历史', () => {
    const messages = Array.from({ length: maxHistoryTurns }, (_, i) => [
      { text: '问题' + i, user: true },
      { text: '回答' + i },
    ]).flat()
    const first = dotText({ messages, history: ['用户 问题0\n助手 回答0', '用户 问题1\n助手 回答1'] })
    const next = appendDot(first, { user: true, text: '新增' })
    expect(next.history).toEqual(['用户 问题1\n助手 回答1'])
    const final = appendDot(rememberDotTurn(next, '用户 新增\n助手 收到'), { text: '收到' })
    expect(dotText(final).history).toEqual(['用户 问题1\n助手 回答1', '用户 新增\n助手 收到'])
  })

  it('历史中的中文短码、口述秘密和密钥不会随供应商切换重发', () => {
    for (const sample of [
      '门锁密码是8152',
      '密码：8152',
      '验证码为 8152',
      '口令 = 8152',
      'API Key is 8152',
      '密码就是「8152」',
      '我的密码: 8152',
    ]) {
      expect(historicalText(sample)).not.toContain('8152')
      expect(contextTurns(exchange(sample, '收到'))[0].user).not.toContain('8152')
      expect(rememberDot([], sample)[0]).not.toContain('8152')
    }
    expect(historicalText('我把 8152 号灯叫月亮')).toContain('8152')
    expect(historicalText('门锁密码是多少')).toBe('门锁密码是多少')
  })
  it('敏感对话从存档中删除后，不能让之前未完成的定时修改重新生效', () => {
    const id = '00000000-0000-4000-8000-000000000001'
    const exchange = [
      { user: true, text: '把刚才的改到' },
      { text: '几点？', waitingRoutineId: id },
    ]
    expect(dotText({ messages: exchange }).messages.at(-1)?.waitingRoutineId).toBe(id)
    for (const tail of [
      [
        { user: true, text: '提醒我吃药', sensitive: true },
        { text: '几点？', privateRevision: 1 },
      ],
      [{ user: true, text: '你好' }],
      [null],
    ]) {
      const stored = dotText({ messages: [...exchange, ...tail], publishedRoutineId: id })
      expect(stored.messages.some((m) => m.waitingRoutineId)).toBe(false)
      expect(dotText(stored).messages.some((m) => m.waitingRoutineId)).toBe(false)
      expect(stored.publishedRoutineId).toBe(id)
      expect(JSON.stringify(stored)).not.toContain('吃药')
    }
    expect(
      dotText({ messages: [{ ...exchange[0], sensitive: true }, exchange[1]] }).messages.at(-1)?.waitingRoutineId,
    ).toBeUndefined()
  })
  it('超出预算后跨过闲聊找回中文错误反馈，近期对话仍按实际先后排列', () => {
    const h = [
      '用户 这台风扇吗\n助手 未运行，门禁权限不足',
      '用户 对就是客厅主灯\n助手 模型提议的参数无效，请换一种说法。',
      ...chat,
    ]
    expect(four(h, '前面为什么会说参数无效')[0]).toBe(h[1])
    expect(four(h, '前面为什么会说参数无效').slice(-2)).toEqual(chat.slice(-2))
    expect(four(h, '你还记得门禁权限的问题吗')[0]).toContain('风扇')
    expect(four(h, '对')).toEqual(chat.slice(-4))
    expect(four(h, '取消')).toEqual(chat.slice(-4))
  })
  it('多次发布和插话后可以按具体设备或确切时间回忆，不把早期指令加入动作判定', () => {
    const early = [
      '确认结果 关闭客厅主灯 2026-12-31 23:10 已发布，等待运行。',
      '确认结果 关闭卧室主灯 2027-01-01 06:00 已发布，等待运行。',
    ]
    const h = [...early, ...chat]
    expect(four(h, '还记得23:10那条吗')[0]).toBe(early[0])
    expect(four(h, '前面卧室主灯怎么安排的')[0]).toBe(early[1])
    const lines = [...exchange('我把书房灯叫小月亮', '已了解'), ...chat.flatMap((t) => exchange(t, '好的'))]
    expect(contextTurns(lines, '还记得小月亮是什么吗')[0].user).toContain('小月亮')
    expect(recentTurns(lines).some((t) => t.user.includes('月亮'))).toBe(false)
  })
  it('保留原来四轮的会话格式，限制持久记录和发送数量，不从原始消息恢复读数或票据', () => {
    expect(decodeDotHistory({ messages: chat })).toEqual([])
    expect(decodeDotHistory([null, 42, {}, '   ', ...chat.slice(-4)])).toEqual(chat.slice(-4))
    let h = chat
    for (let i = 0; i < 100; i++) h = rememberDot(h, '话题' + i)
    expect(h.length).toBe(107)
    expect(dotTurns(h, '最早的问题')[0]).toBe(chat[0])
    const last = rememberDot(h, 'a'.repeat(1599) + '🌙🚀').at(-1)!
    expect(Array.from(last)).toHaveLength(1600)
    expect(last).not.toMatch(/[\uD800-\uDBFF]$/)
    expect(dotTurns(h, '最早的问题')).toHaveLength(107)
    expect(rememberDot(h, '  ')).toEqual(h)
  })
  it('无相关命中时不凭元话语挑选历史，重复词不会挤掉独有的主题', () => {
    const h = [
      '确认结果 17:00 打开加湿器',
      '请帮我请帮我请帮我解释一下',
      '用户 之前提过的事情\n助手 你之前提过它',
      ...chat,
    ]
    expect(four(h, '我之前提过电暖器吗')).toEqual(chat.slice(-4))
    expect(four(h, '请帮我回忆一下加湿器是什么时间启动')[0]).toBe(h[0])
  })
  it('普通聊天无四轮限制，按发出的 JSON 字节和额外开销保留完整轮次', () => {
    const turns = Array.from(
      { length: 150 },
      (_, i) => '用户 ' + i + ' ' + '用'.repeat(495) + '\n助手 ' + '答'.repeat(995) + '未执行',
    )
    const full = dotTurns(turns, '继续', 868928)
    expect(full).toEqual(turns)
    expect(full[120]).toMatch(/未执行$/)
    expect(historyCost('A<>&')).toBeGreaterThan(historyCost('AAAA'))
    const limited = dotTurns(turns, '继续', 32768)
    expect(limited.length).toBeGreaterThan(4)
    expect(limited).toEqual(turns.slice(-limited.length))
    expect(limited.reduce((a, t) => a + historyCost(t), 2)).toBeLessThanOrEqual(32768)
    expect(dotTurns(turns, '继续', 1)).toEqual([])
  })
  it('只有完整会话放不下时才选择旧话题，不多发一轮，不能复活更早的请求', () => {
    const h = [
      '用户 别忘了柜子叫小星星\n助手 已了解',
      ...Array.from({ length: 80 }, (_, i) => '用户 ' + i + ' 之前提过吗\n助手 好的'),
    ]
    const budget = 850
    const sent = dotTurns(h, '还记得小星星吗', budget)
    expect(sent[0]).toBe(h[0])
    expect(sent.length).toBeGreaterThan(4)
    expect(sent.slice(1)).toEqual(h.slice(1 - sent.length))
    expect(sent.reduce((a, t) => a + historyCost(t), 2)).toBeLessThanOrEqual(budget)
    expect(dotTurns(h, '确认', budget)[0]).not.toBe(h[0])
  })
})
