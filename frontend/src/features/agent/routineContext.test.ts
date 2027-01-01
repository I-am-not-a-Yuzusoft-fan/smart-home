import { describe, it, expect } from 'vitest'
import {
  editDraft,
  editReminder,
  receiptItem,
  resolveReference,
  continueSchedule,
  publicationProof,
  sameDraftTargets,
  reviewDay,
} from './routineContext'
import { signature } from './dotFacts'
import {
  reviewFragment,
  timedReference,
  proposalTitle,
  localRoutine,
  namedReference,
  openScheduleList,
  inferredRoutineDate,
} from './routines'
import type { Dashboard, RoutineDraft, Routine } from './client'

const lamp = { id: 'a', room: '书房', name: '阅读灯', typeKey: 'lamp', kind: 'device', schedulable: true }
const home = { now: '2027-01-01T05:32:12Z', zone: 'Asia/Shanghai', items: [lamp] } as Dashboard
const draft: RoutineDraft = {
  title: '阅读',
  repeat: 'once',
  date: '2027-01-02',
  actions: [{ itemId: 'a', minute: 91, on: true }],
}
describe('住宅时区的口头时间', () => {
  it('跨年时按住宅所在地换日，设备名与房间前缀不能重复或丢失', () => {
    const data = {
      ...home,
      now: '2027-12-31T06:03:00Z',
      items: [{ ...home.items[0], name: '客厅主灯', room: '客厅', typeKey: 'ceiling_light' }],
    }
    const prompt = '三点20的时候关闭客厅主灯'
    const pending = {
      kind: 'draft' as const,
      draft: localRoutine(prompt, data) as RoutineDraft,
      implicitDate: inferredRoutineDate(prompt),
    }
    const change = continueSchedule('改成凌晨的三点', pending)!(data)
    expect(change.draft).toMatchObject({ date: '2028-01-01', actions: [{ itemId: 'a', minute: 200, on: false }] })
    expect(reviewDay(change.draft!, data, change.implicitDate, pending)).toContain('明天')
    const restatement = '就是改成凌晨三点20关闭客厅主灯'
    expect(continueSchedule(restatement, { ...pending, draft: change.draft! })!(data).draft).toEqual(change.draft)
    expect(inferredRoutineDate('今天三点20关闭客厅主灯')).toBe(false)
    for (const text of [
      restatement,
      '不打开定时任务',
      '查看定时任务为什么失败',
      '定时任务改到明早三点',
      '读取任务列表再改时间',
    ])
      expect(openScheduleList(text)).toBe(false)
    for (const text of ['查看定时任务', '帮我打开我的定时任务列表', '管理定时任务', '我的定时任务'])
      expect(openScheduleList(text)).toBe(true)
  })
  it('同一时刻纠正时段时保留分钟，并按住宅日历选择下一次凌晨', () => {
    const first = localRoutine('三点20的时候关闭阅读灯', home)
    expect(first).toMatchObject({ date: '2027-01-01', actions: [{ minute: 920, on: false }] })
    const pending = { kind: 'draft' as const, draft: first as RoutineDraft, implicitDate: true }
    const corrected = continueSchedule('改成凌晨的三点', pending)?.(home)
    expect(corrected?.draft).toMatchObject({ date: '2027-01-02', actions: [{ minute: 200, itemId: 'a', on: false }] })
    expect(continueSchedule('就是改成凌晨三点20关闭阅读灯', pending)?.(home).draft).toEqual(corrected?.draft)
    expect(continueSchedule('改成凌晨三点整', pending)?.(home).draft?.actions[0].minute).toBe(180)
    expect(continueSchedule('改成凌晨三点零五分', pending)?.(home).draft?.actions[0].minute).toBe(185)
    expect(continueSchedule('改成凌晨的三点', { ...pending, implicitDate: false })?.(home).draft).toBeUndefined()
    expect(continueSchedule('改成今天凌晨三点二十分', pending)?.(home).draft).toBeUndefined()
  })
  it('完整重述只能接续匹配的草稿，不能偷换设备或误编辑已发布的任务', () => {
    const expected = { date: '2027-01-02', actions: [{ minute: 200, on: false, itemId: 'a' }] }
    const pending = { kind: 'draft' as const, draft: { ...draft, actions: [{ minute: 180, itemId: 'a', on: false }] } }
    for (const prompt of [
      '就是改成凌晨三点20关闭阅读灯',
      '我是说，改到凌晨的三点二十分把阅读灯关掉',
      '改成凌晨03:20关掉它',
    ]) {
      expect(continueSchedule(prompt, pending)?.(home).draft).toMatchObject(expected)
    }
    expect(continueSchedule('就是改成凌晨三点20关闭阅读灯', undefined)?.(home)).toMatchObject({ draft: expected })
    for (const s of [
      '就是改成凌晨三点20关闭别的灯',
      '改成凌晨三点20关闭阅读灯吗',
      '不要改成凌晨三点20关闭阅读灯',
      '改成凌晨三点20关闭阅读灯并打开空调',
      '改成凌晨三点20提醒我关闭阅读灯',
    ]) {
      expect(continueSchedule(s, pending)?.(home).draft).toBeUndefined()
    }
    expect(continueSchedule('改成凌晨三点20关闭阅读灯', { ...pending, id: 'original' })?.(home).id).toBe('original')
  })
  it.each(['今天1点34分', '一点三十四分'])('只给出一个仍未过去的口头时刻 %s', (when) => {
    expect(localRoutine(when + '开启阅读灯', home)).toMatchObject({ date: '2027-01-01', actions: [{ minute: 814 }] })
  })
  it.each(['今天01:34', '今天凌晨一点半', '今天01点34分', '今天1点31分'])('不重写明确或已过时刻 %s', (when) => {
    expect(localRoutine(when + '开启阅读灯', home)).toEqual(expect.any(String))
  })
})
const later: RoutineDraft = { ...draft, actions: [{ ...draft.actions[0], minute: 1115 }] }
const patch = (before: RoutineDraft, note: string) => editDraft(before, reviewFragment(note)!, home)
describe('定时草稿的增量修改', () => {
  it('生成的标题不重复会变化的时间，用户起的名字原样保留', () => {
    const proposal = { ...later, title: '明天18:35开启阅读灯（仅一次）' }
    expect(proposalTitle(proposal, '明天18:35开启阅读灯', home.items).title).toBe('书房阅读灯定时开启')
    expect(proposalTitle(proposal, '命名为明天18:35开启阅读灯', home.items)).toEqual(proposal)
  })
  it('授权版本相同也要检查设备是否移房、改名或失去定时资格', () => {
    expect(sameDraftTargets(later, home, home)).toBe(true)
    for (const update of [{ room: '走廊' }, { name: '新灯' }, { roomHash: 'new' }, { schedulable: false }, { id: 'b' }])
      expect(sameDraftTargets(later, home, { ...home, items: [{ ...home.items[0], ...update }] })).toBe(false)
  })
  it.each(['改成今天', '换到今天', '日期改为今天', '那就今天吧', '请把日期改为今天，其他不变'])(
    '只替换日期 %s',
    (note) => {
      expect(patch(later, note)).toEqual({ draft: { ...later, date: '2027-01-01' } })
    },
  )
  it('过期不发布，问完时间继续补全。可以单独澄清时段', () => {
    const missed = patch(draft, '改成今天')
    expect(missed.problem).toContain('01:31')
    expect(missed.draft.date).toBe('2027-01-01')
    const updated = patch(missed.draft, '那就1点42分')
    expect(updated).toEqual({
      draft: { ...draft, date: '2027-01-01', actions: [{ itemId: 'a', on: true, minute: 822 }] },
    })
    const revised = patch(updated.draft, '提前五分钟')
    expect(revised.draft.actions[0].minute).toBe(817)
    expect(patch(revised.draft, '改为关闭').draft.actions[0]).toEqual({ itemId: 'a', on: false, minute: 817 })
    expect(patch(draft, '指的就是下午这个时间').draft.actions[0].minute).toBe(811)
    expect(patch(later, '改成今天下午').draft).toEqual({ ...later, date: '2027-01-01' })
    expect(patch({ ...later, title: '回家流程' }, '改为六点').draft.actions[0].minute).toBe(1080)
    expect(patch(draft, '改为今天的1点34分').draft.actions[0].minute).toBe(814)
    expect(draft.actions[0].minute).toBe(91)
  })
  it('保留多步间距和操作，跨日、错日和歧义要追问', () => {
    const seq = { ...later, actions: [later.actions[0], { itemId: 'a', minute: 1135, on: false }] }
    expect(patch(seq, '推迟半小时').draft.actions.map((a) => a.minute)).toEqual([1145, 1165])
    expect(patch(seq, '改成今天').draft.actions).toEqual(seq.actions)
    for (const bad of ['2027-02-29', '推迟十小时', '25:00', '改成关', '下午'])
      expect(patch(seq, bad).problem).toBeTruthy()
    for (const free of [
      '今天开它吗',
      '改成今天并打开空调',
      '今天还是明天',
      '不要改成今天',
      '上次是几点',
      '对',
      '改成今天？',
      '记住明天',
    ])
      expect(reviewFragment(free)).toBeUndefined()
  })
  it('时间补充不会擦掉私人提醒正文', () => {
    const reminder = { op: 'add' as const, text: '记得拿眼镜', minute: 1140, date: '2027-01-02' }
    expect(editReminder(reminder, reviewFragment('改成今天')!, home)).toEqual({ ...reminder, date: '2027-01-01' })
    expect(editReminder(reminder, reviewFragment('提前十分钟')!, home)).toEqual({ ...reminder, minute: 1130 })
  })
})
const receipt = {
  ...later,
  id: 'r',
  start: '2027-01-01',
  lastSlot: 0,
  completed: 0,
  zone: home.zone,
  repeat: 'daily',
  date: undefined,
  access: 'v',
  paused: false,
  targets: [{ type: 'lamp', name: lamp.name, room: lamp.room }],
} as Routine
describe('刚发布的任务可提供单一设备，不能提供下一次授权', () => {
  it('只对本地核对过的具体选项回应“对”，仍然只返回草稿', () => {
    const context = { kind: 'draft' as const, draft: { ...draft, actions: [{ itemId: 'a', on: true, minute: 105 }] } }
    const missed = continueSchedule('改成今天', context)!(home)
    expect(missed.question).toContain('13:45')
    expect(continueSchedule('对', missed.waiting)!(home)).toEqual({
      draft: { ...draft, date: '2027-01-01', actions: [{ itemId: 'a', on: true, minute: 825 }] },
    })
    expect(continueSchedule('对', undefined)).toBeUndefined()
    expect(continueSchedule('对', context)).toBeUndefined()
    expect(continueSchedule('对', missed.waiting)!({ ...home, now: '2027-01-01T06:00:00Z' }).draft).toBeUndefined()
  })
  it('缺设备只补设备名，原相对计时从提问算起', () => {
    const ambiguous = {
      ...home,
      items: [home.items[0], { ...home.items[0], name: '过道灯', id: 'b', schedulable: false }],
    }
    expect(namedReference('灯', ambiguous)).toBeUndefined()
    expect(namedReference('阅读灯', ambiguous)?.id).toBe('a')
    const missing = continueSchedule('十分钟后关闭它', undefined)!(home)
    expect(missing.draft).toBeUndefined()
    const clarify = continueSchedule('阅读灯', missing.waiting)!
    expect(clarify({ ...home, now: '2027-01-01T05:38:00Z' }).draft?.actions).toEqual([
      { itemId: 'a', on: false, minute: 822 },
    ])
    expect(clarify({ ...home, now: '2027-01-01T05:43:00Z' }).draft).toBeUndefined()
  })
  it('问时间不抢走上一个设备，换话题后不可凭聊天文本复用回执', () => {
    const receiptLine = { text: '已发布', publication: signature(receipt) }
    const previous = [receiptLine, { user: true, text: '现在几点' }, { text: '13:32', clockAnswer: true }]
    expect(publicationProof(previous)).toBe(receiptLine.publication)
    expect(publicationProof([...previous, { text: '已发布' }])).toBeUndefined()
    const next = continueSchedule('13:40关闭它', undefined, {
      id: 'r',
      access: 'v',
      proof: publicationProof(previous),
    })!({ ...home, routines: [receipt] })
    expect(next.draft?.actions[0]).toEqual({ itemId: 'a', on: false, minute: 820 })
    expect(next.id).toBeUndefined()
  })
  const item = (r: Routine, version = 'v') => receiptItem({ ...home, routines: [r] }, 'r', version, signature(receipt))
  it('另一条任务使用新的日期、开关和周期', () => {
    expect(item(receipt)?.id).toBe('a')
    for (const note of ['13:40分关闭它', '13:40把它关掉', '十分钟后关闭它']) {
      expect(timedReference(note)).toBe(true)
      expect(resolveReference(note, home, item(receipt)!)).toMatchObject({
        date: '2027-01-01',
        repeat: 'once',
        actions: [{ on: false, itemId: 'a', minute: note.startsWith('十') ? 822 : 820 }],
      })
    }
    for (const note of ['它关了吗', '关闭它', '对', '13:40分关闭它吗？', '提醒我13:40关闭它', '13:40关闭它并打开主灯'])
      expect(timedReference(note)).toBe(false)
  })
  it('改名、改动作、撤权、暂停、不唯一时都重新问', () => {
    expect(item(receipt, 'new')).toBeUndefined()
    expect(item({ ...receipt, paused: true })).toBeUndefined()
    expect(item({ ...receipt, actions: draft.actions })).toBeUndefined()
    expect(item({ ...receipt, targets: [{ ...receipt.targets[0], name: '旧灯' }] })).toBeUndefined()
    expect(receiptItem({ ...home, routines: [receipt] }, 'r', 'v', undefined)).toBeUndefined()
  })
})
