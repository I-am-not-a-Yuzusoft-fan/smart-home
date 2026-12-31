import { describe, expect, it } from 'vitest'
import type { Dashboard, RoutineDraft } from './client'
import { immediateControlText, localRoutine, safeRoutineMismatch, wantsRoutine } from './routines'

// Community utterances with added clocks, distractors and follow-up clauses.
// https://github.com/home-assistant/core/issues/87835
// https://github.com/OHF-Voice/intents/discussions/416
// https://github.com/home-assistant/core/issues/163290
// https://github.com/OHF-Voice/intents/blob/main/sentences/zh-CN/_common.yaml
const data = {
  now: '2026-04-07T16:00:00+08:00',
  zone: 'Asia/Shanghai',
  items: [
    ['guest', '客卧', '客卧灯', 'ceiling_light', '吸顶灯'],
    ['night', '客卧', '小夜灯', 'lamp', '床头灯'],
    ['spot', '卧室', '射灯', 'ceiling_light', '吸顶灯'],
    ['left', '卧室', '左侧窗帘', 'curtain', '智能窗帘'],
    ['right', '卧室', '右侧窗帘', 'curtain', '智能窗帘'],
    ['other', '书房', '左侧窗帘', 'curtain', '智能窗帘'],
  ].map(([id, room, name, typeKey, typeName]) => ({ id, room, name, typeKey, typeName, schedulable: true })),
} as Dashboard
const step = (itemId: string, minute: number, on: boolean) => ({ itemId, minute, on })
const draft = (...actions: RoutineDraft['actions']): RoutineDraft => ({ title: '晚间', repeat: 'daily', actions })
const allOff = draft(...['guest', 'night', 'spot'].map((id) => step(id, 1260, false)))

describe('说明现状、即时控制和请求安排有不同的执行时机', () => {
  it.each([
    '我到家了',
    '我刚回家',
    '我们已经到家啦',
    '我每天五点到家',
    '我一般晚上八点回家',
    '我平时九点关灯',
    '卧室射灯已经关了',
    '客卧灯现在开着吗？',
  ])('描述事实或问状态，不拟定默认照明或定时控制 · %s', (prompt) => {
    expect(wantsRoutine(prompt)).toBe(false)
    expect(localRoutine(prompt, data)).toBeUndefined()
    expect(safeRoutineMismatch(prompt, data, allOff)).toBeTruthy()
  })
  it.each([
    ['我到家了，帮我打开客卧灯', '打开客卧灯'],
    ['刚刚回家，麻烦你关闭射灯', '关闭射灯'],
    ['我已经到家了，立刻把客卧灯关掉', '把客卧灯关掉'],
    ['现在就打开客卧灯', '打开客卧灯'],
    ['请关闭射灯', '关闭射灯'],
    ['把客卧灯关掉', '把客卧灯关掉'],
  ])('回到即时控制路径，模型不能另造定时 · %s', (prompt, command) => {
    expect(wantsRoutine(prompt)).toBe(false)
    expect(localRoutine(prompt, data)).toBeUndefined()
    expect(immediateControlText(prompt)).toBe(command)
    expect(safeRoutineMismatch(prompt, data, allOff)).toBeTruthy()
  })
  it.each(['我到家了，别开客卧灯', '我回家了，射灯打开了吗？', '如果我到家了，打开射灯'])(
    '绝不把否定、询问或假设改写成即时控制 · %s',
    (prompt) => {
      expect(immediateControlText(prompt)).toBe(prompt)
      expect(typeof localRoutine(prompt, data)).not.toBe('object')
      expect(safeRoutineMismatch(prompt, data, allOff)).toBeTruthy()
    },
  )
  it('明确要求到家触发时不能在没有下班时刻时默认为每天五点', () => {
    const text = '我回家时自动打开客卧灯'
    expect(wantsRoutine(text)).toBe(true)
    expect(typeof localRoutine(text, data)).toBe('string')
    expect(safeRoutineMismatch(text, data, draft(step('guest', 1020, true)))).toBeTruthy()
  })
  it('已经到家是背景，明确的延时和之后的日期仍然有效', () => {
    expect(localRoutine('我到家了，十分钟后关闭射灯', data)).toMatchObject({
      repeat: 'once',
      date: '2026-04-07',
      actions: [step('spot', 970, false)],
    })
    expect(localRoutine('我回家了，明天九点打开客卧灯', data)).toMatchObject({
      repeat: 'once',
      date: '2026-04-08',
      actions: [step('guest', 540, true)],
    })
    expect(localRoutine('我每天五点到家，打开射灯', data)).toMatchObject({
      repeat: 'daily',
      actions: [step('spot', 1020, true)],
    })
  })
  it('独立命令和已有任务里的追加步骤由调用方提供的修改上下文区分', () => {
    const text = '把客卧灯也打开'
    const update = draft(step('spot', 1020, true), step('guest', 1020, true))
    expect(safeRoutineMismatch(text, data, update)).toBeTruthy()
    expect(safeRoutineMismatch(text, data, update, true)).toBeUndefined()
    expect(safeRoutineMismatch('现在打开客卧灯', data, update, true)).toBeTruthy()
  })
  it('晚上的十二点是夜间零点，中午的十二点是正午', () => {
    expect(localRoutine('每晚十一点打开客卧灯，十二点关掉', data)).toMatchObject({
      repeat: 'daily',
      actions: [step('guest', 0, false), step('guest', 1380, true)],
    })
    const midnight: RoutineDraft = {
      title: '夜灯',
      repeat: 'once',
      date: '2026-04-08',
      actions: [step('guest', 30, false)],
    }
    expect(localRoutine('今晚十二点半关客卧灯', data)).toMatchObject({
      repeat: midnight.repeat,
      date: midnight.date,
      actions: midnight.actions,
    })
    expect(safeRoutineMismatch('今晚十二点半关客卧灯', data, midnight)).toBeUndefined()
    expect(localRoutine('明天中午十二点关客卧灯', data)).toMatchObject({
      repeat: 'once',
      date: '2026-04-08',
      actions: [step('guest', 720, false)],
    })
  })
  it.each([
    '帮我配置一套5回家流程',
    '帮我推荐一套合适的回家方案',
    '在刚才的计划里新增一个开灯步骤',
    '把原来的那一步换成打开客卧灯',
    '读书半个小时以后，再帮我开个灯',
  ])('开放式方案和已有任务调整仍可由模型补充 · %s', (prompt) => {
    expect(safeRoutineMismatch(prompt, data, draft(step('guest', 1020, true)))).toBeUndefined()
  })
})

describe('Dot 中文口语的设备范围', () => {
  it.each([
    ['每晚九点关闭客卧灯', step('guest', 1260, false)],
    ['麻烦你，每晚九点把客卧灯关了，谢谢', step('guest', 1260, false)],
    ['每晚九点帮我关一下客卧灯', step('guest', 1260, false)],
    ['每晚九点，客卧灯关掉吧', step('guest', 1260, false)],
    ['每晚九点打开射灯', step('spot', 1260, true)],
    ['每晚九点打开卧室的左侧窗帘', step('left', 1260, true)],
    ['每晚九点把卧室的右侧窗帘拉上', step('right', 1260, false)],
  ] as const)('名称匹配到一件设备时只处理这一件 · %s', (prompt, expected) => {
    expect(wantsRoutine(prompt)).toBe(true)
    expect(localRoutine(prompt, data)).toMatchObject({ repeat: 'daily', actions: [expected] })
    expect(safeRoutineMismatch(prompt, data, draft(expected))).toBeUndefined()
    expect(safeRoutineMismatch(prompt, data, allOff)).toBeTruthy()
  })

  it('主动指明范围时可覆盖房间或全屋', () => {
    expect(localRoutine('每晚九点把客卧所有的灯都关了', data)).toMatchObject({
      actions: [step('guest', 1260, false), step('night', 1260, false)],
    })
    expect(localRoutine('每晚九点把全屋的灯关了', data)).toMatchObject({ actions: allOff.actions })
  })

  it.each(['关灯', '关掉它', '再关掉', '把这盏灯关了'])('省略名称时沿用之前的灯 · %s', (followUp) => {
    const prompt = '每天八点开客卧灯，九点' + followUp
    const start = step('guest', 480, true)
    expect(localRoutine(prompt, data)).toMatchObject({ actions: [start, step('guest', 540, false)] })
    expect(
      safeRoutineMismatch(prompt, data, draft(start, step('guest', 540, false), step('night', 540, false))),
    ).toBeTruthy()
  })

  it('显式改变范围或目标后不沿用先前的灯', () => {
    expect(localRoutine('每天八点开客卧灯，晚上九点关掉所有灯', data)).toMatchObject({
      actions: [step('guest', 480, true), ...allOff.actions],
    })
    expect(localRoutine('每天八点打开客卧灯并拉上卧室右侧窗帘', data)).toMatchObject({
      actions: [step('guest', 480, true), step('right', 480, false)],
    })
  })

  it('时段也能沿用，明确说早上时恢复上午时刻', () => {
    expect(localRoutine('每晚八点开客卧灯，九点关掉它', data)).toMatchObject({
      actions: [step('guest', 1200, true), step('guest', 1260, false)],
    })
    expect(localRoutine('每晚八点开客卧灯，早上九点关掉它', data)).toMatchObject({
      actions: [step('guest', 540, false), step('guest', 1200, true)],
    })
  })

  it('随后只说类别时，先从前一步涉及的多种设备中筛选', () => {
    expect(localRoutine('每天八点开客卧灯和卧室左侧窗帘，九点关灯', data)).toMatchObject({
      actions: [step('guest', 480, true), step('left', 480, true), step('guest', 540, false)],
    })
  })

  it('开放式表达可以交给模型，已有明确步骤仍然需要执行', () => {
    const prompt = '每天八点打开客卧灯，九点给我常读书的位置打点光'
    const closeEnough = draft(step('guest', 480, true), step('night', 540, true))
    expect(safeRoutineMismatch(prompt, data, closeEnough)).toBeUndefined()
    expect(safeRoutineMismatch(prompt, data, allOff)).toBeTruthy()
  })

  it('可以先交代到家时刻，再提出方案或指定单独设备', () => {
    expect(localRoutine('我一般五点到家，帮我安排一个回家流程', data)).toMatchObject({
      repeat: 'daily',
      actions: [step('guest', 1020, true)],
    })
    expect(localRoutine('我每天五点到家，帮我打开射灯', data)).toMatchObject({
      repeat: 'daily',
      actions: [step('spot', 1020, true)],
    })
    expect(typeof localRoutine('我五点到家，帮我开一下车库的灯', data)).toBe('string')
  })

  it.each(['射灯和筒灯', '筒灯和射灯'])('两个点名的设备有一个缺失时，不能换成别的灯 · %s', (subject) => {
    const prompt = '每晚九点关闭' + subject
    expect(typeof localRoutine(prompt, data)).toBe('string')
    expect(safeRoutineMismatch(prompt, data, allOff)).toBeTruthy()
    expect(safeRoutineMismatch(prompt, data, draft(step('spot', 1260, false)))).toBeTruthy()
  })

  it.each([
    '每晚九点只关那盏灯',
    '每晚九点只关一盏灯',
    '每晚九点把它关掉',
    '每晚九点开左侧窗帘',
    '每晚九点关客卧灯还是射灯',
    '每晚九点不要开客卧灯',
    '每晚九点是关灯吗',
  ])('歧义、否定或询问不能转成全屋操作 · %s', (prompt) => {
    expect(typeof localRoutine(prompt, data)).toBe('string')
    expect(safeRoutineMismatch(prompt, data, allOff)).toBeTruthy()
  })

  it('多件设备之后的单数指代需要澄清', () => {
    const prompt = '每天八点打开客卧所有灯，九点把它关掉'
    expect(typeof localRoutine(prompt, data)).toBe('string')
    expect(
      safeRoutineMismatch(
        prompt,
        data,
        draft(step('guest', 480, true), step('night', 480, true), step('guest', 540, false), step('night', 540, false)),
      ),
    ).toBeTruthy()
  })
})
