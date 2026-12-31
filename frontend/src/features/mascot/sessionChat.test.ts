import { describe, expect, it } from 'vitest'
import { channelKey, contextTurns, safeLines, type SessionLine } from './sessionChat.ts'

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
  it('明确回忆时可找回较早的主题，其余使用最近对话', () => {
    const early = dialog('我给米家台灯起的昵称是星星', '好')
    const raw = [...early, ...Array.from({ length: 9 }, (_, i) => dialog('日常问题' + i, '回答' + i)).flat()]
    expect(contextTurns(raw)).toHaveLength(4)
    expect(contextTurns(raw)[0].user).toBe('日常问题5')
    const recalled = contextTurns(raw, '还记得我之前给米家台灯起的昵称吗')
    expect(recalled).toHaveLength(4)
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
})
