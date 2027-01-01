import type { AgentItem, Dashboard, JournalChange, RoutineDraft } from './client'
import { minuteText, onText } from './client'
import { clock, clockReading, expired, homeTime, onceDate, spokenMinute } from './intent'
import { currentRoutine, signature, validTargets, focusedDevice, type DeviceFocus } from './dotFacts'
import type { DotLine } from '../mascot/ChatModels'
import {
  localRoutine,
  inferredRoutineDate,
  namedReference,
  refineRoutine,
  reviewFragment,
  routineRestatement,
  routineTargetName,
  timedReference,
} from './routines'

type Fragment = NonNullable<ReturnType<typeof reviewFragment>>
type Review = { draft: RoutineDraft; problem?: string }
type Reminder = Extract<JournalChange, { op: 'add' }>
type Timeline = Pick<RoutineDraft, 'repeat' | 'date'> & { minutes: number[]; title?: string; implicitDate?: boolean }

// These are working fields, never approval tokens. After a clarification,
// only an application-created alternative can give "yes" a specific meaning.
export type ScheduleContext =
  | { kind: 'draft'; draft: RoutineDraft; id?: string; alternative?: RoutineDraft; implicitDate?: boolean }
  | { kind: 'target'; request: string; askedAt: string }

function changeTime(from: Timeline, change: Exclude<Fragment, { kind: 'power' }>, data: Dashboard): Timeline | string {
  const last = Math.max(...from.minutes)
  let offset = 0
  let { date, repeat } = from
  if (change.kind === 'shift') {
    if (!Number.isInteger(change.minutes) || !change.minutes) return '请给出至少一分钟的调整量。'
    offset = change.minutes
  } else {
    repeat = change.repeat ?? repeat
    if (change.date) {
      date = onceDate(change.date, last, data)
      if (!date) return '这个日期无效，请补充有效日期。'
    }
    if (repeat !== 'once') date = undefined
    let time: RegExpMatchArray | null
    if (change.kind === 'period') {
      if (new Set(from.minutes).size !== 1) return '请说明要调整哪一步的时段。'
      time = (change.period + (Math.floor(last / 60) % 12 || 12) + '点' + (last % 60) + '分').match(clock)
    } else {
      time = change.time
    }
    if (time) {
      const reading = clockReading(time, /到家|回家/.test(from.title ?? '') ? '下午' : undefined)
      if ('problem' in reading) return reading.problem
      let minute = reading.minute
      // Correcting just the half of the day (15:20 -> 凌晨的三点)
      // preserves the existing minutes. A literal 03:00 or 三点整 wins.
      if (
        time[1] &&
        !time[3] &&
        !time[4] &&
        !time[0].endsWith('整') &&
        !reading.endOfDay &&
        Math.abs(Math.floor(last / 60) - Math.floor(minute / 60)) === 12
      )
        minute += last % 60
      if (repeat === 'once') {
        if (date === homeTime(data).date) minute = spokenMinute(time, minute, '今天', data)
        if (reading.endOfDay && date) date = onceDate(date, minute, data, true)
      } else if (reading.endOfDay && repeat !== 'daily') return '午夜会跨天，请给出具体日期。'
      offset = minute - last
    }
  }
  const minutes = from.minutes.map((n) => n + offset)
  if (minutes.some((n) => !Number.isInteger(n) || n < 0 || n >= 1440)) return '这会跨过午夜，请分开说明日期和时刻。'
  if (
    repeat === 'once' &&
    (!date ||
      (from.implicitDate && change.kind !== 'shift' && !change.date && (change.kind === 'period' || change.time)))
  )
    date = onceDate(undefined, Math.min(...minutes), data)
  return { minutes, date, repeat }
}

function timeProblem({ minutes, repeat, date }: Timeline, data: Dashboard) {
  const first = Math.min(...minutes)
  if (repeat === 'once' && (!date || expired(date, first, data)))
    return (date ?? '所选日期') + ' ' + minuteText(first) + ' 已经过了。请补充一个将来的时间。'
}

export function editReminder(from: Reminder, change: Fragment, data: Dashboard) {
  if (from.minute === null || change.kind === 'power') return '请补充提醒的日期或时刻。'
  const next = changeTime(
    { repeat: from.date ? 'once' : 'daily', date: from.date, minutes: [from.minute] },
    change,
    data,
  )
  if (typeof next === 'string') return next
  if (next.repeat !== 'once' && next.repeat !== 'daily') return '提醒支持每天或指定日期。'
  return timeProblem(next, data) ?? { ...from, date: next.date, minute: next.minutes[0] }
}

export function editDraft(from: RoutineDraft, change: Fragment, data: Dashboard, implicitDate = false): Review {
  if (change.kind === 'power') {
    if (from.actions.length !== 1) return { draft: from, problem: '请指定要改开关的步骤。' }
    if (from.actions[0].on === change.on) return { draft: from }
    const result = refineRoutine(from, change.on ? '改成开启' : '改成关闭', data)
    return typeof result === 'string' ? { draft: from, problem: result } : { draft: result }
  }
  const next = changeTime({ ...from, implicitDate, minutes: from.actions.map((a) => a.minute) }, change, data)
  if (typeof next === 'string') return { draft: from, problem: next }
  const actions = from.actions.map((a, i) => ({ ...a, minute: next.minutes[i] }))
  const draft = { ...from, repeat: next.repeat, date: next.date, actions }
  return { draft, problem: timeProblem(next, data) }
}

// Offer an explicit choice, never silently shift a literal time by 12 hours
// on a date-only correction. The answer can only request another review.
export function afternoonOption(draft: RoutineDraft, data: Dashboard) {
  const now = homeTime(data)
  const first = draft.actions[0]
  if (
    draft.repeat !== 'once' ||
    draft.date !== now.date ||
    draft.actions.length !== 1 ||
    first.minute < 60 ||
    first.minute >= 720 ||
    first.minute > now.minute ||
    first.minute + 720 <= now.minute
  )
    return
  return { ...draft, actions: [{ ...first, minute: first.minute + 720 }] }
}

export function receiptItem(
  data: Dashboard,
  id: string | undefined,
  access: string | undefined,
  proof: string | undefined,
) {
  if (!id || !proof) return
  const r = data.routines?.find((r) => currentRoutine(r, id, access, data.zone))
  if (
    !r ||
    r.paused ||
    !validTargets(data, r) ||
    signature(r) !== proof ||
    new Set(r.actions.map((a) => a.itemId)).size !== 1
  )
    return
  return data.items.find((i) => i.id === r.actions[0].itemId && i.schedulable)
}

export function resolveReference(request: string, data: Dashboard, item: AgentItem) {
  const draft = localRoutine(request, data, item.id)
  if (!draft || typeof draft === 'string') return draft
  if (draft.actions.length !== 1 || draft.actions[0].itemId !== item.id) return
  return draft
}
// Defer interpretation until the fresh dashboard has arrived. A relative
// timer waiting for a device still runs from the original request.
type Continuation = {
  draft?: RoutineDraft
  id?: string
  question?: string
  waiting?: ScheduleContext
  implicitDate?: boolean
  detached?: boolean
}
type Resume = (data: Dashboard) => Continuation

export function reviewDay(draft: RoutineDraft, data: Dashboard, implicitDate?: boolean, prior?: ScheduleContext) {
  if (!draft.date || draft.repeat !== 'once') return
  const today = homeTime(data).date
  if (draft.date === today) return '今天'
  if (draft.date !== onceDate('明天', 0, data)) return draft.date
  const crossed =
    implicitDate &&
    prior?.kind === 'draft' &&
    prior.draft.date === today &&
    expired(today, draft.actions[0].minute, data)
  return crossed ? '今天这个时刻已过，草稿改到明天' : '明天'
}
const affirmative = /^(?:是的?|没错|对的?|就是|就这个|好[的啊]?|可以|嗯嗯?|行)[。！!]*$/

// The dashboard revision covers the user's tool settings. An item can
// still be renamed or moved between the initial review and a short edit.
export function sameDraftTargets(draft: RoutineDraft, original: Dashboard, fresh: Dashboard) {
  return draft.actions.every((a) => {
    const before = original.items.find((i) => i.id === a.itemId)
    return !!before && !!focusedDevice(fresh, before)?.schedulable
  })
}

export function publicationProof(messages: DotLine[]) {
  // A clock read does not change which equipment was being discussed.
  let n = messages.length - 1
  while (n >= 2 && messages[n].clockAnswer && messages[n - 1].user) n -= 2
  return messages[n]?.publication
}

export function continueSchedule(
  text: string,
  previous: ScheduleContext | undefined,
  receipt?: { id?: string; access?: string; proof?: string; focus?: DeviceFocus },
): Resume | undefined {
  const restated = routineRestatement(text, previous?.kind === 'draft')
  if (restated && previous?.kind !== 'draft') {
    // A discarded/legacy draft has no authority to replace an older
    // published task. A complete new request may open its own review.
    return (data) => {
      const target = namedReference(restated.subject, data)
      const draft = target && localRoutine(restated.command, data)
      if (typeof draft === 'string') return { question: draft }
      if (
        !target ||
        !draft ||
        draft.actions.length !== 1 ||
        draft.actions[0].itemId !== target.id ||
        draft.actions[0].on !== restated.on
      )
        return { question: '没有找到可接续的草稿。请核对设备名称和要改的步骤，原任务未变。' }
      return { draft, implicitDate: inferredRoutineDate(text), detached: true }
    }
  }
  if (!restated && timedReference(text)) {
    return (data) => {
      const item = receipt?.focus
        ? focusedDevice(data, receipt.focus)
        : receiptItem(data, receipt?.id, receipt?.access, receipt?.proof)
      if (!item?.schedulable)
        return {
          question: '我记下了时间和操作。你说的是哪件设备？只要补充房间和设备名就好。',
          waiting: { kind: 'target', request: text, askedAt: data.now },
        }
      return referenceReview(text, data, item)
    }
  }
  if (previous?.kind === 'target') {
    return (data) => {
      const item = namedReference(text, data)
      if (!item) return {}
      return referenceReview(previous.request, { ...data, now: previous.askedAt }, item, data)
    }
  }
  if (previous?.kind !== 'draft') return
  const change = restated?.when ?? reviewFragment(text)
  const alternative = previous.alternative && affirmative.test(text) ? previous.alternative : undefined
  if (!change && !alternative) return
  return (data) => {
    if (restated) {
      const only = previous.draft.actions.length === 1 ? previous.draft.actions[0] : undefined
      const target = restated.subject === '它' ? only?.itemId : namedReference(restated.subject, data)?.id
      if (!only || only.itemId !== target || only.on !== restated.on)
        return {
          question: '你补充的设备或动作和原草稿不同。是要换设备、改开关，还是只改时间？尚未发布。',
          waiting: previous,
        }
    }
    const implicitDate =
      previous.implicitDate &&
      !previous.id &&
      (!change || change.kind === 'shift' || change.kind === 'power' || !change.repeat)
    const { draft, problem } = alternative
      ? {
          draft: alternative,
          problem: timeProblem({ ...alternative, minutes: alternative.actions.map((a) => a.minute) }, data),
        }
      : editDraft(previous.draft, change!, data, implicitDate)
    if (!problem) return { draft, id: previous.id, implicitDate }
    const option = change?.kind === 'calendar' && change.date && !change.time ? afternoonOption(draft, data) : undefined
    const item = data.items.find((i) => i.id === draft.actions[0].itemId)
    const subject =
      draft.actions.length === 1 && item ? onText(draft.actions[0].on) + routineTargetName(item) : draft.title
    const question =
      '还在修改「' +
      subject +
      '」，尚未发布。' +
      problem +
      (option ? '你指的是今天 ' + minuteText(option.actions[0].minute) + ' 吗？回复“对”可查看新草稿。' : '')
    return { question, waiting: { kind: 'draft', draft, id: previous.id, alternative: option, implicitDate } }
  }
}

function referenceReview(text: string, data: Dashboard, item: AgentItem, now = data): Continuation {
  const draft = resolveReference(text, data, item)
  if (!draft || typeof draft === 'string') return { question: draft || '请补充要定时操作的设备和时间。' }
  const problem = timeProblem({ ...draft, minutes: draft.actions.map((a) => a.minute) }, now)
  if (problem) return { question: problem, waiting: { kind: 'draft', draft } }
  return { draft, implicitDate: inferredRoutineDate(text) }
}
