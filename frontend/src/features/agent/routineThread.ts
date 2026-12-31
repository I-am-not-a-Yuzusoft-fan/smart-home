import type { Dashboard, RoutineAction, RoutineDraft } from './client'
import {
  addStep,
  hasRoutineTime,
  refineRoutine,
  reminderOnly,
  removeStep,
  revisionField,
  routineManagement,
  safeRoutineMismatch,
  stepIndex,
} from './routines'
import { editInstruction } from './movement'
import type { DotLine } from '../mascot/ChatModels'

const changes = new RegExp('(?:改|换|调整?)(?:到|至|成|为)|改(?:一下|下)?|' + removeStep.source + '|' + addStep.source)
const task = /定时|计划|流程|任务/
const oneStep = /(?:一|这|那|第[\d一二两三四五六七八九十]+)步/
const recent =
  /^(?:刚才|刚刚|之前|原来|上一个|上一条|这个|这条|那个|那条)的?(?:那个|那条|这个|这条)?的?(?:(?:定时)?(?:计划|流程|任务|方案|安排))?/
const prefix = /^(?:帮我|请|麻烦你?|那(?!个|条)|就|还是|再|时间|稍微|把|将|在|从|给|往|嗯|啊|对了|,)+/
const creation = /再(?:加|设|来|建)|另(?:建|外|设)|新(?:增|建|的)|多一条/
const clarify = '你想修改哪条定时任务？可在「定时任务」里选择要修改的计划。原任务未变。'
const mismatch = '这次方案改变了你没有指定的时间、设备或动作，未发布。请再说一下要调整的那一步。'

// Keep commas between separate edits. Dropping them can turn two changes into
// one device name or remove a condition on the second step.
const clean = (text: string) =>
  text
    .normalize('NFKC')
    .replace(/\s/g, '')
    .replace(/[。!]+$/, '')
const changeStem = (s: string) => clean(s).replace(/(?:[.,、]|嗯|呃|额|那个|这个)+$/, '')
export const awaitingRevision = (text: string) => /(?:改|换|调整?)(?:到|至|成|为)$/.test(changeStem(text))

// Only the immediately preceding clarification may bind a bare time to
// an existing task. Resolve its immutable receipt again, never a list index
// or the title of another task. The model still gets the user's raw text.
export function resumeRevision(text: string, data: Dashboard, messages: DotLine[]) {
  const question = messages.at(-1)
  const request = messages.at(-2)
  if (!question?.waitingRoutineId || question.user || !request?.user || !awaitingRevision(request.text)) return
  const value = clean(text).replace(prefix, '')
  if (revisionField(value) !== 'calendar') return
  const prior = data.routines?.find((r) => r.id === question.waitingRoutineId) ?? clarify
  return { prior, request: changeStem(request.text) + value }
}

function stepSubject(subject: string, previous?: RoutineDraft) {
  const title = previous && clean(previous.title)
  const scope = title ? subject.replace(title, '') : subject
  return scope
    .replace(/[「」“”"]/g, '')
    .replace(prefix, '')
    .replace(recent, '')
    .replace(/^(?:中的|里的|里$|中$|的|时间|,|把|将|就|再)+/, '')
    .replace(/(?<=.)(?:这一步|那一步|步骤|时间|,)+$/, '')
}

// Bind only to a unique title or a receipt in this conversation. The order of
// the dashboard and a partially matching task name cannot identify a routine.
export function routineEdit(text: string, data: Dashboard, receipt?: string) {
  const manage = routineManagement(text)
  if (manage) return manage
  const list = data.routines ?? []
  const s = clean(text).replace(/[「“"]([^」”"]+)[」”"]/g, (quoted, title: string) =>
    list.some((r) => clean(r.title) === title) ? title : quoted,
  )
  const change = changes.exec(s)
  if (!change || reminderOnly(s)) return
  const value = s.slice(change.index + change[0].length)
  const before = s.slice(0, change.index)
  const structural = addStep.test(change[0]) || removeStep.test(change[0])
  const subject = removeStep.test(change[0]) && !before ? value : before
  if (creation.test(subject)) return
  // "先别开窗" removes a step. "先别改" cancels the whole edit.
  const intent = before + change[0] + value.replace(/(?:先别|不要|先不)(?=开|关|启|停|拉)/g, '')
  if (!editInstruction(intent.replace(/明天|今天|后天/g, ''))) return
  const named = list.filter((r) => r.title && subject.includes(clean(r.title)))
  const unique = named.filter(
    (r) => !named.some((o) => clean(o.title) !== clean(r.title) && clean(o.title).includes(clean(r.title))),
  )
  if (unique.length > 1) return '有同名任务。' + clarify
  if (unique.length === 1) {
    const title = clean(unique[0].title)
    const index = subject.indexOf(title)
    const suffix = subject.slice(index + title.length)
    if (stepSubject(subject.slice(0, index)) || (suffix && !/^(?:里|中|的|时间|任务|计划|流程|,)/.test(suffix)))
      return clarify
    return unique[0]
  }

  const step = stepSubject(subject)
  const timed = hasRoutineTime(value)
  if (structural) {
    if (!task.test(subject) && !oneStep.test(s) && !/步骤/.test(s)) return
    if (task.test(step)) return clarify
    return list.find((r) => r.id === receipt) ?? clarify
  }
  if (!step && awaitingRevision(s) && (task.test(subject) || recent.test(subject.replace(prefix, '')))) {
    return list.find((r) => r.id === receipt) ?? clarify
  }
  if (
    !timed &&
    !task.test(subject) &&
    (revisionField(value) !== 'power' || (step && !oneStep.test(subject) && !/(?:里|中)的/.test(subject)))
  )
    return
  if (task.test(step)) return clarify
  const previous = list.find((r) => r.id === receipt)
  if (step && !oneStep.test(step) && !recent.test(subject.replace(prefix, ''))) {
    // A bare device edit is only a schedule edit when it specifies a clock
    // and can be applied to an actual step in the previously published job.
    if (!previous || !timed || typeof refineRoutine(previous, revisionNote(s, previous), data) === 'string') return
  }
  return previous ?? clarify
}

export function revisionNote(text: string, previous?: RoutineDraft) {
  const s = clean(text)
  const change = changes.exec(s)
  if (!change) return s
  if (!change.index && removeStep.test(change[0])) return change[0] + stepSubject(s.slice(change[0].length), previous)
  const step = stepSubject(s.slice(0, change.index), previous)
  return step + s.slice(change.index).replace(/^(?:换|调整?)(到|至|成|为)/, '改$1')
}

const sameStep = (a: RoutineAction, b: RoutineAction) => a.itemId === b.itemId && a.minute === b.minute && a.on === b.on
const sameCalendar = (a: RoutineDraft, b: RoutineDraft) => a.repeat === b.repeat && (a.date || '') === (b.date || '')
const sameActions = (a: RoutineDraft, b: RoutineDraft) =>
  sameCalendar(a, b) &&
  a.actions.length === b.actions.length &&
  a.actions.every((old) => b.actions.some((next) => sameStep(old, next)))

// If a plain clock or calendar edit fails validation (e.g. 25:00) it cannot
// justify changing anything else. Leave open-ended additions to the model.
export function checkRevision(
  text: string,
  snapshot: Dashboard,
  draft: RoutineDraft,
  previous?: RoutineDraft,
  plannedAt?: string,
) {
  const data = plannedAt ? { ...snapshot, now: plannedAt } : snapshot
  const manage = routineManagement(text)
  if (manage) return manage
  if (!previous) return safeRoutineMismatch(text, data, draft)
  const note = revisionNote(text, previous)
  const expected = refineRoutine(previous, note, data)
  if (typeof expected !== 'string') return sameActions(expected, draft) ? undefined : mismatch
  const change = changes.exec(note)
  const value = change ? note.slice(change.index + change[0].length) : note
  if (change && removeStep.test(change[0])) return expected
  if (change && addStep.test(change[0])) {
    // Only newly proposed actions can satisfy "add". An old lamp already in
    // the plan cannot be used as evidence for adding an unrelated device.
    const extra = draft.actions.filter((a) => !previous.actions.some((b) => sameStep(a, b)))
    if (
      !sameCalendar(previous, draft) ||
      !extra.length ||
      previous.actions.length + extra.length !== draft.actions.length ||
      (oneStep.test(note) && extra.length !== 1)
    )
      return mismatch
    return safeRoutineMismatch(note, data, { ...draft, actions: extra }, true)
  }
  if (revisionField(value)) {
    if (!change?.index) return sameActions(previous, draft) ? undefined : mismatch
    if (stepIndex(note.slice(0, change.index), previous.actions.length) !== undefined) return expected
    // The model may understand a selector outside the local grammar. Apply the
    // requested field change to each affected original step and compare results.
    const affected = previous.actions.filter((old) => !draft.actions.some((next) => sameStep(old, next)))
    if (previous.actions.length !== draft.actions.length || (oneStep.test(note) && affected.length > 1)) return mismatch
    for (const old of affected) {
      const updated = refineRoutine({ ...previous, actions: [old] }, note.slice(change.index), data)
      if (
        typeof updated === 'string' ||
        !sameCalendar(updated, draft) ||
        !draft.actions.some((a) => sameStep(a, updated.actions[0]))
      )
        return mismatch
    }
    if (!affected.length && !sameCalendar(previous, draft)) return mismatch
  }
  return safeRoutineMismatch(note, data, draft, true)
}
