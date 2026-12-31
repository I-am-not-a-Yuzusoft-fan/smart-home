import { describe, expect, it, vi } from 'vitest'
import {
  channelKey,
  contextTurns,
  safeLines,
  writeTab,
  readTab,
  retentionNotice,
  visibleMessages,
  type SessionLine,
} from './sessionChat.ts'
import { dotText, dotTurns, maxHistoryTurns } from './threadRecall.ts'

const identity = { provider: 'deepseek', model: 'deepseek-flash', personal: true }
const line = (role: 'user' | 'assistant', text: string, more = {}): SessionLine => ({
  id: text,
  role,
  text,
  createdAt: 10,
  ...more,
})
const dialog = (user: string, reply: string) => [line('user', user), line('assistant', reply)]

describe('当前登录与标签页的聊天历史', () => {
  it('隔离家庭、账号、登录会话和本地模式，API 共享历史', () => {
    const key = channelKey('user/home', 'login', identity)
    const others = [
      channelKey('sibling/home', 'login', identity),
      channelKey('user/home2', 'login', identity),
      channelKey('user/home', 'another', identity),
      channelKey('user/home', 'login'),
    ]
    const shared = [
      channelKey('user/home', 'login', { ...identity, provider: 'custom' }),
      channelKey('user/home', 'login', { ...identity, model: 'deepseek-v4-pro' }),
      channelKey('user/home', 'login', { ...identity, personal: false }),
    ]
    expect(shared.every((k) => k === key)).toBe(true)
    expect(others).not.toContain(key)
    expect(key).toContain('smarthome:butler-')
  })
  it('只记展示文字，丢弃确认能力、图像、私有检查结果，保留失败和撤销', () => {
    const raw = [
      ...dialog('把米家台灯放桌上', '你说的是哪张桌子？'),
      line('user', '客厅那张'),
      line('assistant', '桌面放不下', { parseResult: { confirmationToken: 'never' }, canvasImage: 'SECRET' }),
      line('user', '全屋检查'),
      line('assistant', 'private', { privateRevision: 23 }),
      ...dialog('撤回上一步', '已撤回'),
    ]
    const saved = safeLines(raw)
    expect(JSON.stringify(saved)).not.toMatch(/never|SECRET|private|全屋检查/)
    expect(contextTurns(saved)).toEqual([
      { user: '把米家台灯放桌上', assistant: '你说的是哪张桌子？' },
      { user: '客厅那张', assistant: '桌面放不下' },
      { user: '撤回上一步', assistant: '已撤回' },
    ])
    expect(safeLines([null, {}, 'test'])).toEqual([])
  })
  it('预算够时保留完整会话，不要求用户说特定提示词', () => {
    const early = dialog('我给米家台灯起的昵称是星星', '好')
    const raw = [...early, ...Array.from({ length: 9 }, (_, i) => dialog('日常问题' + i, '回答' + i)).flat()]
    expect(contextTurns(raw)).toHaveLength(10)
    expect(contextTurns(raw)[0].user).toContain('星星')
    const recalled = contextTurns(raw, '还记得我之前给米家台灯起的昵称吗')
    expect(recalled).toHaveLength(10)
    expect(recalled[0].user).toContain('星星')
    expect(recalled.at(-1)?.user).toBe('日常问题8')
  })
  it('拒绝和失败不能变成下一轮的成功回执', () => {
    const data = [
      line('user', '开灯'),
      line('assistant', '待确认'),
      line('assistant', '已拒绝，未执行。'),
      line('user', '你好'),
    ]
    expect(contextTurns(data)).toEqual([{ user: '开灯', assistant: '待确认\n已拒绝，未执行。' }])
  })
  it('设备读数只留在当下，跨供应商续聊保留语义、失败状态，防止重复发送凭据', () => {
    const entries = [
      line('user', '书房台灯亮度多少'),
      line('assistant', '实测 55%', { id: 'answer-1', historyText: '已核对书房台灯亮度，具体值需重新读取。' }),
      line('user', '前一件事情的 token=temporarySecret0000001', { id: 'question-2' }),
      line('assistant', '没能设置，你可以继续说明要核对哪件。'),
    ]
    const saved = safeLines(entries)
    for (const data of [saved, contextTurns(entries, '那就减半'), contextTurns(saved)]) {
      expect(JSON.stringify(data)).not.toMatch(/55%|temporarySecret/)
      expect(JSON.stringify(data)).toContain('已核对书房台灯亮度')
      expect(JSON.stringify(data)).toContain('没能设置')
    }
  })
  it('长答复不会丢失尾部操作结果，跨越原 160 条显示上限后仍能找到早期设备', () => {
    const entries = [
      ...dialog('起初指的是哪件', '书房净化器'),
      ...Array.from({ length: 90 }, (_, i) => dialog('问题' + i, '好的')).flat(),
      line('user', '调节'),
      line('assistant', 'x'.repeat(4000), { outcome: '已拒绝，未执行。' }),
    ]
    const turns = contextTurns(entries, '继续', 868928)
    expect(turns.length).toBe(92)
    expect(turns.at(0)?.assistant).toBe('书房净化器')
    expect(turns.at(-1)?.assistant).toMatch(/已拒绝，未执行。$/)
    expect(turns.at(-1)?.assistant.length).toBeLessThanOrEqual(4000)
  })
  it('浏览器空间不足时保留最近记录，不能复活旧焦点或旧授权', () => {
    const snapshots = new Map([
      ['thread', 'old'],
      ['mode', 'old'],
      ['focus', 'old'],
    ])
    vi.stubGlobal('sessionStorage', {
      setItem(key: string, value: string) {
        if (key !== 'thread' || value.length > 125) throw Error('quota')
        snapshots.set(key, value)
      },
      removeItem(key: string) {
        snapshots.delete(key)
      },
    })
    try {
      const messages = Array.from({ length: 50 }, (_, i) => '消息' + i)
      expect(writeTab('thread', { messages, history: messages })).toBe('recent')
      expect(snapshots.get('thread')).toContain('消息49')
      expect(snapshots.get('thread')).not.toContain('消息0')
      expect(writeTab('mode', { provider: 'deepseek' })).toBe('memory')
      expect(writeTab('focus', { item: '灯' })).toBe('memory')
      expect(snapshots.has('focus') || snapshots.has('mode')).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('容量降级后，不再外发已经从 Dot 界面消失的提问，即使读数占据不同数量的消息', () => {
    const questions = ['甲的状态', '乙的状态', '丙的状态', '最后一问']
    const history = questions.map((q, i) => '用户 ' + q + '\n助手 ' + (i < 3 ? '已查阅，需重新读取。' : '收到'))
    const data = dotText({
      messages: questions.flatMap((text, i) => [
        { text, user: true },
        i < 3 ? { text: '不存储的读数', privateRevision: 1 } : { text: '收到' },
      ]),
      history,
    })
    expect(data.history).toEqual(history)
    const limit = JSON.stringify(data).length - 1
    let snapshot = ''
    vi.stubGlobal('sessionStorage', {
      setItem(_: string, value: string) {
        if (value.length > limit) throw Error('quota')
        snapshot = value
      },
      getItem: () => snapshot,
    })
    try {
      expect(writeTab('dot', data)).toBe('recent')
      const restored = dotText(readTab('dot'))
      expect(restored.messages.map((m) => m.text)).toEqual(['最后一问', '收到'])
      expect(dotTurns(restored.history, '继续')).toEqual(history.slice(-1))
      expect(snapshot).not.toMatch(/丙的状态|不存储的读数/)
      expect(data.history).toEqual(history)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('问答超过存储上限后，界面、存档和外发仍从同一轮开始', () => {
    const messages = Array.from({ length: maxHistoryTurns + 1 }, (_, i) => dialog('问题' + i, '答复' + i)).flat()
    const visible = visibleMessages(messages)
    const sent = contextTurns(visible, '最早的问题', 868928)
    expect(visible.length).toBe(2 * maxHistoryTurns)
    expect(visible[0].text).toBe('问题1')
    expect(safeLines(visible)[0].text).toBe(sent[0].user)
    expect(retentionNotice('saved', visible.length, 0)).toContain(String(2 * maxHistoryTurns))
    expect(retentionNotice('saved', 2 * 1536, 1536)).toBeUndefined()
    expect(retentionNotice('saved', 3000, maxHistoryTurns)).toContain(String(maxHistoryTurns))
    expect(retentionNotice('recent', visible.length, 0)).toContain('浏览器存储空间不足')
  })
})
