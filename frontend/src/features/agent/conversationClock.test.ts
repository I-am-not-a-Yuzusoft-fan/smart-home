import { describe, expect, it } from 'vitest'
import type { Dashboard, Routine, RoutineDraft } from './client'
import { schedule } from './intent'
import { describeRoutine, localRoutine, reminderOnly, safeRoutineMismatch, wantsRoutine } from './routines'
import { checkRevision } from './routineThread'

const at = '2026-12-31T15:07:48Z'
const home = {
  zone: 'Asia/Shanghai',
  now: at,
  items: [
    { id: 'main', typeKey: 'ceiling_light', name: '客厅主灯', room: '客厅', schedulable: true },
    { id: 'alt', typeKey: 'ceiling_light', name: '主卧主灯', room: '主卧', schedulable: true },
  ],
} as Dashboard
const once = (minute: number, date = '2026-12-31'): RoutineDraft => ({
  title: '关闭客厅主灯',
  repeat: 'once',
  date,
  actions: [{ minute, itemId: 'main', on: false }],
})

describe('使用住宅时钟，省略小时与延迟有不同的锚点', () => {
  it.each([
    ['10分的时候关闭客厅主灯', 1390],
    ['十分的时候关客厅主灯', 1390],
    ['等到 10 分，帮我把客厅主灯关掉', 1390],
    ['十五分时关客厅主灯', 1395],
    ['23:10时关客厅主灯', 1390],
    ['到五十八分的时候关闭客厅主灯', 1438],
    ['10分钟后关闭客厅主灯', 1397],
    ['10分后关闭客厅主灯', 1397],
    ['23点10分关闭客厅主灯', 1390],
    ['今天23:10分的时候关闭客厅主灯', 1390],
  ])('%s', (phrase, minute) => {
    expect(wantsRoutine(phrase)).toBe(true)
    expect(localRoutine(phrase, home)).toMatchObject({
      repeat: 'once',
      date: '2026-12-31',
      actions: once(minute).actions,
    })
    const stale = { ...home, now: '2026-12-30T08:08:00Z' }
    expect(checkRevision(phrase, stale, once(minute), undefined, at)).toBeUndefined()
    for (const bad of [
      once(minute - 1),
      once(minute, '2027-01-01'),
      { ...once(minute), repeat: 'daily' as const, date: undefined },
    ]) {
      expect(safeRoutineMismatch(phrase, home, bad)).toBeTruthy()
    }
  })

  it.each(['7分的时候关客厅主灯', '3分时关闭客厅主灯', '60分的时候关客厅主灯', '75分的时候关客厅主灯'])(
    '不猜已经过去或非法的分钟 %s',
    (phrase) => {
      expect(typeof localRoutine(phrase, home)).toBe('string')
      expect(safeRoutineMismatch(phrase, home, once(1390))).toBeTruthy()
    },
  )

  it('在住宅午夜按日历翻页，避免把重复和延迟混淆', () => {
    const d = { ...home, now: '2026-12-31T23:56:10+08:00' }
    expect(localRoutine('十分钟后关闭客厅主灯', d)).toMatchObject({ date: '2027-01-01', actions: once(6).actions })
    expect(wantsRoutine('亮度调到十分之一')).toBe(false)
    expect(wantsRoutine('我给它打十分')).toBe(false)
  })

  it('同名房间前缀只显示一次', () => {
    const r = { ...once(1390), targets: [{ name: '客厅主灯', room: '客厅', type: 'ceiling_light' }] } as Routine
    expect(describeRoutine(r)).not.toContain('客厅客厅')
  })
})

describe('明确的日历、单次时刻和经过时长', () => {
  it.each([
    ['请帮我十分钟之后关闭客厅主灯', 1397, '2026-12-31'],
    ['再过十分钟关闭客厅主灯', 1397, '2026-12-31'],
    ['半个小时后关闭客厅主灯', 1417, '2026-12-31'],
    ['一小时十分钟后关闭客厅主灯', 17, '2027-01-01'],
    ['１个半小时后关闭客厅主灯', 37, '2027-01-01'],
    ['二十三点十分的时候关闭客厅主灯', 1390, '2026-12-31'],
    ['设置定时任务，在今天晚上11:10分的时候关闭客厅主灯', 1390, '2026-12-31'],
    ['明天凌晨零点零五分关闭客厅主灯', 5, '2027-01-01'],
    ['那就10分的时候关闭客厅主灯', 1390, '2026-12-31'],
    ['你到十分的时候帮我把客厅主灯关了', 1390, '2026-12-31'],
    ['23:9关闭客厅主灯', 1389, '2026-12-31'],
    ['下个小时的10分关闭客厅主灯', 10, '2027-01-01'],
    ['明早七点十五关闭客厅主灯', 435, '2027-01-01'],
    ['明天早上七点三刻关闭客厅主灯', 465, '2027-01-01'],
    ['今晚十一点一刻关闭客厅主灯', 1395, '2026-12-31'],
    ['明早七点过一刻关闭客厅主灯', 435, '2027-01-01'],
    ['等十分钟后关闭客厅主灯', 1397, '2026-12-31'],
    ['从现在开始，十分钟后关闭客厅主灯', 1397, '2026-12-31'],
    ['从现在起十分钟后把客厅主灯关了', 1397, '2026-12-31'],
    ['下一个小时的10分关闭客厅主灯', 10, '2027-01-01'],
    ['然后在10分执行关闭客厅主灯', 1390, '2026-12-31'],
    ['一百二十分钟后关闭客厅主灯', 67, '2027-01-01'],
  ])('完整解析 %s', (prompt, minute, date) => {
    expect(wantsRoutine(prompt)).toBe(true)
    const draft = once(minute, date)
    expect(localRoutine(prompt, home)).toMatchObject({ repeat: 'once', date, actions: draft.actions })
    expect(safeRoutineMismatch(prompt, home, draft)).toBeUndefined()
    expect(safeRoutineMismatch(prompt, home, once(minute + 1, date))).toBeTruthy()
  })

  it.each([
    '设置定时任务，在今天11:10分的时候关闭客厅主灯',
    '今天23:07关闭客厅主灯',
    '23:07关闭客厅主灯',
    '2026-12-30 23:15关闭客厅主灯',
    '2027-02-29 23:15关闭客厅主灯',
    '每天10分的时候关闭客厅主灯',
    '明天10分的时候关闭客厅主灯',
    '10分的时候，20分的时候关闭客厅主灯',
    '10分钟后，20分钟后关闭客厅主灯',
    '零分钟后关闭客厅主灯',
    '10081分钟后关闭客厅主灯',
    '每天十分钟后关闭客厅主灯',
    '1.5小时后关闭客厅主灯',
    '负十分钟后关闭客厅主灯',
    '十分钟关闭客厅主灯',
    '半分钟后关闭客厅主灯',
    '十秒后关闭客厅主灯',
    '10分关客厅主灯，20分打开主卧主灯',
    '10分，20分关闭客厅主灯',
    '每个小时的10分关闭客厅主灯',
    '一百二分钟后关闭客厅主灯',
    '今天下一个小时的10分关闭客厅主灯',
  ])('不能按默认时间或错误日期接受提案 %s', (prompt) => {
    expect(wantsRoutine(prompt)).toBe(true)
    expect(typeof localRoutine(prompt, home)).toBe('string')
    expect(safeRoutineMismatch(prompt, home, once(1390))).toBeTruthy()
  })

  it('每日的已过时刻仍可作为下一次重复，提醒和设备共用时长解析', () => {
    expect(localRoutine('每天11:10关闭客厅主灯', home)).toMatchObject({ repeat: 'daily', actions: once(670).actions })
    expect(schedule('一个小时十分钟后提醒我关灯', home)).toEqual({ date: '2027-01-01', minute: 17, text: '关灯' })
    expect(schedule('今天11:10提醒我关灯', home)).toBeUndefined()
  })

  it('动作需要模型补全时也要保留单一明确时间', () => {
    const phrase = '10分的时候帮我关闭我常用的那一盏大灯'
    expect(safeRoutineMismatch(phrase, home, once(1390))).toBeUndefined()
    expect(safeRoutineMismatch(phrase, home, once(1397))).toBeTruthy()
  })

  it.each([
    '10分的时候关闭客厅主灯，晚安',
    '我准备睡了，23:10关客厅主灯',
    '23:10关闭客厅主灯，拜托了',
    '23:10，23:10关闭客厅主灯，晚安',
    '23:10关闭客厅主灯，23:20我就睡了',
  ])('附加说明不能授权第二件设备 %s', (prompt) => {
    const requested = once(1390)
    expect(checkRevision(prompt, home, requested)).toBeUndefined()
    for (const on of [true, false]) {
      const actions = [...requested.actions, { itemId: 'alt', minute: 1390, on }]
      expect(checkRevision(prompt, home, { ...requested, actions })).toBeTruthy()
    }
  })

  it.each(['23:10，23:20关闭客厅主灯', '23:10关闭客厅主灯，23:20'])('独立时刻缺少动作时不能忽略 %s', (prompt) => {
    expect(checkRevision(prompt, home, once(1390))).toBeTruthy()
    expect(typeof localRoutine(prompt, home)).toBe('string')
  })

  it('补全设备别称只允许补齐对应时刻和方向的一步', () => {
    const prompt = '23:10关闭客厅主灯，23:20打开我常用的那一盏大灯，晚安'
    const requested = once(1390)
    const other = { itemId: 'alt', minute: 1400, on: true }
    const expected = { ...requested, actions: [...requested.actions, other] }
    expect(checkRevision(prompt, home, expected)).toBeUndefined()
    expect(checkRevision(prompt, home, { ...expected, date: '2027-01-01' })).toBeTruthy()
    expect(checkRevision(prompt, home, { ...expected, repeat: 'daily', date: undefined })).toBeTruthy()
    for (const extra of [
      [],
      [{ ...other, on: false }],
      [{ ...other, minute: 1410 }],
      [other, { ...other, minute: 1420 }],
    ]) {
      expect(checkRevision(prompt, home, { ...requested, actions: [...requested.actions, ...extra] })).toBeTruthy()
    }
  })

  it('只有实际待修改的任务才能沿用原步骤，用户输入文字不能充当修改凭据', () => {
    const first = once(1390)
    const other = { itemId: 'alt', minute: 1400, on: true }
    const prior = { ...first, actions: [...first.actions, other] }
    const changed = { ...first, actions: [...first.actions, { ...other, minute: 1410 }] }
    expect(checkRevision('把第二步改到23:30', home, changed, prior)).toBeUndefined()
    expect(checkRevision('把第二步改到23:30', home, first, prior)).toBeTruthy()
    const unbound = '修改定时流程，明天七点关闭客厅主灯'
    expect(checkRevision(unbound, home, { title: '错误', repeat: 'daily', actions: [other] })).toBeTruthy()
    expect(checkRevision(unbound, home, once(420, '2027-01-01'))).toBeTruthy()
    expect(reminderOnly('修改定时流程，明天七点提醒我关灯')).toBe(true)
  })

  it.each([
    '十分钟后关客厅主灯，现在打开主卧主灯',
    '现在先开主卧主灯，十分钟后关闭客厅主灯',
    '现在把主卧主灯打开，十分钟后关客厅主灯',
  ])('不把即时动作和定时动作压成同一时刻 %s', (prompt) => {
    const wrong = { ...once(1397), actions: [...once(1397).actions, { minute: 1397, itemId: 'alt', on: true }] }
    expect(safeRoutineMismatch(prompt, home, wrong)).toBeTruthy()
    expect(localRoutine(prompt, home)).toMatch(/分开/)
  })

  it('同一日的两个明确时刻分别核对，跨午夜须拆分', () => {
    const prompt = '23:10关闭客厅主灯，23:20打开主卧主灯'
    const plan = { ...once(1390), actions: [...once(1390).actions, { minute: 1400, itemId: 'alt', on: true }] }
    expect(localRoutine(prompt, home)).toMatchObject({ date: plan.date, actions: plan.actions })
    expect(safeRoutineMismatch(prompt, home, plan)).toBeUndefined()
    expect(safeRoutineMismatch(prompt, home, once(1390))).toBeTruthy()
    expect(localRoutine('23:10关闭客厅主灯，零点五分打开主卧主灯', home)).toMatch(/跨越午夜/)
  })

  it.each(['玄关灯', '玄关开关', '开关', '关灯器'])('动作和完整设备名分开识别 %s', (name) => {
    const data = { ...home, items: [{ ...home.items[0], name }] }
    const draft = { ...once(1390), actions: [{ minute: 1390, itemId: 'main', on: true }] }
    for (const prompt of ['10分的时候打开' + name, '10分的时候把' + name + '打开']) {
      expect(localRoutine(prompt, data)).toMatchObject({ actions: draft.actions })
      expect(safeRoutineMismatch(prompt, data, draft)).toBeUndefined()
      expect(safeRoutineMismatch(prompt, data, once(1390))).toBeTruthy()
    }
    expect(safeRoutineMismatch('10分的时候' + name, data, draft)).toBeTruthy()
  })

  it.each([
    ['工作日凌晨零点五分关闭客厅主灯', 'weekdays', 5],
    ['周末晚上十一点一刻关闭客厅主灯', 'weekends', 1395],
    ['每晚十二点一刻关闭客厅主灯', 'daily', 15],
  ] as const)('重复日历和目标时段保持一致 %s', (prompt, repeat, minute) => {
    const proposed = { ...once(minute), repeat, date: undefined }
    expect(localRoutine(prompt, home)).toMatchObject({ repeat, actions: proposed.actions })
    expect(safeRoutineMismatch(prompt, home, proposed)).toBeUndefined()
    expect(safeRoutineMismatch(prompt, home, once(minute))).toBeTruthy()
    expect(safeRoutineMismatch(prompt, home, { ...proposed, actions: once(minute - 1).actions })).toBeTruthy()
  })

  it.each([
    ['今晚零点五分关闭客厅主灯', 5, '2027-01-01'],
    ['明晚十二点半关闭客厅主灯', 30, '2027-01-02'],
    ['明天中午十二点半关闭客厅主灯', 750, '2027-01-01'],
    ['今晚23:15关闭客厅主灯', 1395, '2026-12-31'],
    ['明天晚上十一点打开客厅主灯，十一点半关闭主卧主灯', 1380, '2027-01-01'],
  ])('区分晚上、凌晨和中午 %s', (prompt, minute, date) => {
    const draft = localRoutine(prompt, home) as RoutineDraft
    expect(draft).toMatchObject({ repeat: 'once', date })
    expect(draft.actions[0].minute).toBe(minute)
    expect(safeRoutineMismatch(prompt, home, draft)).toBeUndefined()
  })

  it.each([
    '工作日晚上十二点半关闭客厅主灯',
    '周末晚上零点五分关闭客厅主灯',
    '明天上午十二点关闭客厅主灯',
    '明天早上十二点半关闭客厅主灯',
    '明天晚上十一点打开客厅主灯，零点五分关闭主卧主灯',
    '工作日晚上十一点打开客厅主灯，1:00关闭主卧主灯',
  ])('日历可能错位时先澄清 %s', (prompt) => {
    expect(typeof localRoutine(prompt, home)).toBe('string')
  })

  it('上午十二点澄清中午和午夜，不能建议改成每日任务', () => {
    expect(localRoutine('明天上午十二点关闭客厅主灯', home)).toMatch(/中午.*凌晨/)
    expect(schedule('明天上午十二点提醒我关灯', home)).toBeUndefined()
  })

  it.each([
    ['明天中午十一点半', 690],
    ['明天中午11:30', 690],
    ['明天中午12:30', 750],
    ['明天正午十二点', 720],
    ['明天中午一点半', 810],
    ['明天中午13:15', 795],
    ['明天午后两点', 840],
    ['明天傍晚七点', 1140],
    ['明天晚间九点', 1260],
    ['明天晚7:30', 1170],
    ['明天夜里十一点', 1380],
    ['明天清晨六点', 360],
  ] as const)('同一时段在定时、模型草稿与提醒中一致 %s', (when, minute) => {
    const prompt = when + '关闭客厅主灯'
    const desired = once(minute, '2027-01-01')
    expect(localRoutine(prompt, home)).toMatchObject({ repeat: 'once', date: desired.date, actions: desired.actions })
    expect(checkRevision(prompt, home, desired)).toBeUndefined()
    expect(checkRevision(prompt, home, once((minute + 720) % 1440, desired.date))).toBeTruthy()
    expect(schedule(when + '提醒我关灯', home)).toEqual({ date: desired.date, minute, text: '关灯' })
  })

  it.each([
    ['明天中午十一点开客厅主灯，十一点半关闭', 660, 690],
    ['明天中午十二点开客厅主灯，一点半关闭', 720, 810],
    ['明天傍晚六点开客厅主灯，七点半关闭', 1080, 1170],
    ['明天中午十一点开客厅主灯，晚上十一点关闭', 660, 1380],
  ] as const)('后续中文钟点仅继承一次时段 %s', (prompt, start, end) => {
    const expected = {
      ...once(end, '2027-01-01'),
      actions: [
        { minute: start, itemId: 'main', on: true },
        { minute: end, itemId: 'main', on: false },
      ],
    }
    expect(localRoutine(prompt, home)).toMatchObject({ actions: expected.actions })
    expect(checkRevision(prompt, home, expected)).toBeUndefined()
  })

  it.each(['明天晚上1点', '明天夜里两点', '明天中午九点半', '明天中午零点', '明天晚上14:30'])(
    '时段冲突先澄清，不改成另一个时段 %s',
    (when) => {
      const prompt = when + '关闭客厅主灯'
      expect(typeof localRoutine(prompt, home)).toBe('string')
      expect(checkRevision(prompt, home, once(780, '2027-01-01'))).toBeTruthy()
      expect(schedule(when + '提醒我关灯', home)).toBeUndefined()
    },
  )
})
