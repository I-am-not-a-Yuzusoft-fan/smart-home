import { describe, expect, it } from 'vitest'
import type { Dashboard, RoutineDraft } from './client'
import { localRoutine, refineRoutine, safeRoutineMismatch } from './routines'

const data = {
  now: '2026-04-07T16:00:00+08:00',
  zone: 'Asia/Shanghai',
  items: [
    ['main', '客厅', '客厅主灯', 'ceiling_light', '吸顶灯'],
    ['read', '书房', '阅读灯', 'desk_lamp', '智能台灯'],
    ['bed', '卧室', '阅读灯', 'desk_lamp', '智能台灯'],
    ['hall', '玄关', '玄关灯', 'light_strip', '灯带'],
    ['fan1', '客厅', '落地扇', 'fan', '风扇'],
    ['fan2', '书房', '静音扇', 'fan', '风扇'],
    ['mist', '客厅', '加湿器', 'humidifier', '加湿器'],
    ['blind', '书房', '窗帘', 'curtain', '智能窗帘'],
    ['window', '客厅', '推窗器', 'smart_window', '电动推窗器'],
    ['offline', '餐厅', '吊灯', 'ceiling_light', '吸顶灯'],
  ].map(([id, room, name, typeKey, typeName]) => ({
    id,
    room,
    name,
    typeKey,
    typeName,
    schedulable: id !== 'offline',
  })),
} as Dashboard
const at = (itemId: string, minute: number, on: boolean) => ({ itemId, minute, on })
const plan = (text: string) => localRoutine(text, data)

describe('模型草案和用户的明确要求一致', () => {
  const prompt = '每天8点打开书房阅读灯，晚上9点关闭客厅主灯'
  const valid: RoutineDraft = {
    title: '早晚照明',
    repeat: 'daily',
    actions: [at('read', 480, true), at('main', 1260, false)],
  }
  it.each([
    { ...valid, actions: [at('bed', 480, true), at('main', 1260, false)] },
    { ...valid, actions: [at('read', 480, true), at('main', 540, false)] },
    { ...valid, actions: [at('read', 480, true), at('main', 1260, true)] },
    { ...valid, actions: [at('read', 480, true)] },
    { ...valid, actions: [...valid.actions, at('mist', 1280, true)] },
    { ...valid, repeat: 'weekends' as const },
  ])('拒绝换设备、时间、方向、范围或周期 · %#', (proposal) => {
    expect(safeRoutineMismatch(prompt, data, proposal)).toBeTruthy()
  })
  it('不强制模型照搬默认流程或使用固定句式', () => {
    expect(safeRoutineMismatch(prompt, data, valid)).toBeUndefined()
    expect(safeRoutineMismatch('帮我配置一套5回家流程', data, valid)).toBeUndefined()
    expect(safeRoutineMismatch('每天早晨读书时照亮桌面，夜里休息前关掉大灯', data, valid)).toBeUndefined()
  })
  it('不接受把没有匹配的房间改成其他房间', () => {
    expect(safeRoutineMismatch('每天9点关闭厨房的灯', data, valid)).toBeTruthy()
  })
  it('明确写出的非法时刻不能让模型自行替换', () => {
    expect(safeRoutineMismatch('每天8点打开书房阅读灯，21:70关闭客厅主灯', data, valid)).toBeTruthy()
  })
})

describe('定时动作的设备和范围', () => {
  it.each([
    '每天晚上九点关闭厨房的灯',
    '每天9点关闭餐厅吊灯',
    '每天9点关闭书房的客厅主灯',
    '每天9点关闭阅读灯',
    '每天9点打开客厅主灯和不存在的灯',
    '每天9点关闭书房的灯吗',
    '每天9点不开客厅主灯',
    '每天9点关闭客厅主灯，同时打开客厅主灯',
  ])('条件不成立或用户没有下指令时先澄清 · %s', (text) => {
    expect(typeof plan(text)).toBe('string')
  })

  it('房间和类型同时限定，名称中的“关”与开关指令互不干扰', () => {
    expect(plan('每天九点打开玄关灯')).toMatchObject({ actions: [at('hall', 540, true)] })
    expect(plan('每天九点把书房的风扇关掉')).toMatchObject({ actions: [at('fan2', 540, false)] })
    expect(plan('每晚九点关书房台灯')).toMatchObject({ repeat: 'daily', actions: [at('read', 1260, false)] })
  })

  it('全屋可定时灯和单独点名的设备范围不同', () => {
    expect(plan('每天九点关闭全屋所有可定时的灯')).toMatchObject({
      actions: ['main', 'read', 'bed', 'hall'].map((id) => at(id, 540, false)),
    })
    expect(plan('每天九点关闭书房的阅读灯和客厅主灯')).toMatchObject({
      actions: [at('read', 540, false), at('main', 540, false)],
    })
  })

  it('只对省略设备的回家流程采用默认设备和提前准备时间', () => {
    expect(plan('帮我配置一套5回家流程')).toMatchObject({
      actions: [at('mist', 1015, true), at('main', 1020, true), at('window', 1020, true)],
    })
    expect(plan('每天17:00回家时打开加湿器')).toMatchObject({ actions: [at('mist', 1020, true)] })
  })

  it('房间不同但同名的设备在任务列表可以区分，修改后仍保留正确方向', () => {
    const a = plan('每天八点打开书房阅读灯') as RoutineDraft
    const b = plan('每天八点打开卧室阅读灯') as RoutineDraft
    expect(a.title).toContain('书房')
    expect(a.title).not.toBe(b.title)
    const changed = refineRoutine(a, '改为关灯', data) as RoutineDraft
    expect(changed.title).toContain('关')
    expect(changed.title).not.toBe(a.title)
  })
})

describe('时间和开关按步骤绑定', () => {
  it.each([
    '晚上十一点开书房阅读灯，凌晨一点再关掉',
    '23:00打开书房阅读灯，01:00关闭书房阅读灯',
    '明天晚上十一点开书房阅读灯，然后凌晨一点关闭',
  ])('一次性任务不能为适配单个日期而颠倒跨午夜的动作 · %s', (text) => {
    const reversed: RoutineDraft = {
      title: '夜灯',
      repeat: 'once',
      date: '2026-04-08',
      actions: [at('read', 60, false), at('read', 1380, true)],
    }
    expect(typeof plan(text)).toBe('string')
    expect(safeRoutineMismatch(text, data, reversed)).toBeTruthy()
    expect(typeof refineRoutine(reversed, '改成' + text, data)).toBe('string')
  })

  it('每天重复可以按同一住宅日排序，明确单日的正常顺序也能发布', () => {
    expect(plan('每晚十一点开书房阅读灯，凌晨一点关掉')).toMatchObject({
      repeat: 'daily',
      actions: [at('read', 60, false), at('read', 1380, true)],
    })
    expect(plan('明天凌晨一点关闭书房阅读灯，晚上十一点打开')).toMatchObject({
      repeat: 'once',
      date: '2026-04-08',
      actions: [at('read', 60, false), at('read', 1380, true)],
    })
  })
  it.each([
    '每天8点打开客厅主灯，晚上9点关闭书房阅读灯',
    '每天先把客厅主灯在8点打开，然后晚上9点关掉书房的阅读灯',
    '每天8点打开客厅主灯晚上9点关闭书房阅读灯',
  ])('不同时间和不同灯 · %s', (text) => {
    expect(plan(text)).toMatchObject({ actions: [at('main', 480, true), at('read', 1260, false)] })
  })

  it('同一分钟两盏灯方向相反，窗帘与电动窗也分开处理', () => {
    expect(plan('每天8点打开客厅主灯，关闭书房阅读灯')).toMatchObject({
      actions: [at('main', 480, true), at('read', 480, false)],
    })
    expect(plan('每天8点打开书房窗帘，关上客厅窗户')).toMatchObject({
      actions: [at('blind', 480, true), at('window', 480, false)],
    })
  })

  it.each(['每天八点打开客厅主灯，九点关闭客厅主灯', '每天八点打开客厅主灯，九点再关掉'])(
    '同一盏灯的两次操作都保留 · %s',
    (text) => {
      expect(plan(text)).toMatchObject({ actions: [at('main', 480, true), at('main', 540, false)] })
    },
  )

  it.each(['每天8点开灯，25点关灯', '明天8点开灯，后天9点关灯', '工作日8点开灯，周末9点关灯'])(
    '不能放进一个有效任务时不生成残缺草案 · %s',
    (text) => expect(typeof plan(text)).toBe('string'),
  )
})

describe('只修改指明的字段和步骤', () => {
  const daily: RoutineDraft = {
    title: '阅读',
    repeat: 'daily',
    actions: [at('read', 480, true), at('bed', 480, true), at('main', 540, false)],
  }
  it.each([
    ['改到 8 点', 480, 'daily'],
    ['把刚才的改到 8 点', 480, 'daily'],
    ['改到晚上 9:00', 1260, 'daily'],
    ['把之前的任务改成周末', 540, 'weekends'],
    ['改成周末', 540, 'weekends'],
    ['换成周末', 540, 'weekends'],
    ['调到晚上八点', 1200, 'daily'],
  ] as const)('保留指代明确的上一项任务 · %s', (text, minute, repeat) => {
    const prior = { ...daily, actions: [at('main', 540, false)] }
    expect(refineRoutine(prior, text, data)).toMatchObject({ repeat, actions: [at('main', minute, false)] })
  })
  it('跨房同名时只修改指定房间，无法确认设备时不改全体', () => {
    expect(refineRoutine(daily, '去掉书房的阅读灯', data)).toMatchObject({
      actions: [at('bed', 480, true), at('main', 540, false)],
    })
    expect(refineRoutine(daily, '把书房阅读灯改成关闭', data)).toMatchObject({
      actions: [at('read', 480, false), at('bed', 480, true), at('main', 540, false)],
    })
    expect(refineRoutine(daily, '把书房阅读灯改成关灯', data)).toMatchObject({
      title: '阅读',
      actions: [at('read', 480, false), at('bed', 480, true), at('main', 540, false)],
    })
    expect(typeof refineRoutine(daily, '把书房阅读灯改成关卧室阅读灯', data)).toBe('string')
    expect(typeof refineRoutine(daily, '把厨房灯改到十点', data)).toBe('string')
    expect(typeof refineRoutine(daily, '去掉阅读灯', data)).toBe('string')
    expect(daily.actions).toEqual([at('read', 480, true), at('bed', 480, true), at('main', 540, false)])
  })

  it('改动一次性任务的时间或开关不重算日期，明确改日期才替换', () => {
    const once = plan('后天九点打开书房阅读灯') as RoutineDraft
    expect(once.date).toBe('2026-04-09')
    expect(refineRoutine(once, '改到下午六点', data)).toMatchObject({
      date: '2026-04-09',
      actions: [at('read', 1080, true)],
    })
    expect(refineRoutine(once, '改成关闭', data)).toMatchObject({
      date: '2026-04-09',
      actions: [at('read', 540, false)],
    })
    expect(refineRoutine(once, '改到明天', data)).toMatchObject({
      date: '2026-04-08',
      actions: [at('read', 540, true)],
    })
  })

  it('一件设备有多个时刻时按原步骤修改，不能把两步并到同一分钟', () => {
    const paired: RoutineDraft = {
      title: '晨灯',
      repeat: 'daily',
      actions: [at('main', 480, true), at('main', 540, false)],
    }
    expect(refineRoutine(paired, '把九点的关灯改到十点', data)).toMatchObject({
      actions: [at('main', 480, true), at('main', 600, false)],
    })
    expect(typeof refineRoutine(paired, '把客厅主灯改到十点', data)).toBe('string')
  })

  it('用整套动作重写后保留原设备范围和未改动的日期，并支持明确改设备和周期', () => {
    const prior: RoutineDraft = {
      title: '书桌照明',
      repeat: 'once',
      date: '2026-04-09',
      actions: [at('read', 480, true)],
    }
    expect(refineRoutine(prior, '改成八点开灯，晚上九点关灯', data)).toMatchObject({
      title: prior.title,
      repeat: 'once',
      date: '2026-04-09',
      actions: [at('read', 480, true), at('read', 1260, false)],
    })
    expect(refineRoutine(prior, '改成每天八点开灯，晚上九点关灯', data)).toMatchObject({
      repeat: 'daily',
      date: undefined,
      actions: [at('read', 480, true), at('read', 1260, false)],
    })
    expect(refineRoutine(prior, '改成周末八点打开卧室阅读灯，九点再关闭', data)).toMatchObject({
      repeat: 'weekends',
      date: undefined,
      actions: [at('bed', 480, true), at('bed', 540, false)],
    })
    expect(prior.actions).toEqual([at('read', 480, true)])
  })
  it('整套重写遇到没有明确对象的多设备任务或非法时刻时，不能只保留部分动作', () => {
    expect(typeof refineRoutine(daily, '改成八点开，晚上九点关', data)).toBe('string')
    expect(typeof refineRoutine(daily, '改成每天八点开灯，25点关灯', data)).toBe('string')
    expect(typeof refineRoutine(daily, '改成每天八点开灯，九点关厨房的灯', data)).toBe('string')
  })
})
