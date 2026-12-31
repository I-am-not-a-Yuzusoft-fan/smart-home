import type { Dashboard } from './client'
import type { Proposal } from './inference'
import { localRoutine, safeRoutineMismatch } from './routines'
import type { DotLine } from '../mascot/ChatModels'

const clip = (text: string, size: number) => Array.from(text).slice(0, size).join('')

export function personalRequest(prompt: string) {
  const s = prompt.normalize('NFKC').replace(/\s/g, '')
  return (
    /^(?:请)?(?:帮我|给我)?(?:记住|记下|备忘|记录|设置(?:一个)?提醒|提醒我)/.test(s) ||
    /(?:点|时|分|分钟后|:[0-9]{2}|明天|每天)[,]?提醒我/.test(s)
  )
}

export function dialogueTurn(prompt: string, answer: string) {
  return '用户 ' + clip(prompt, 500) + '\n助手 ' + clip(answer, 1000)
}

// The one-off preview shows exactly the user's visible questions. No model
// history, private reports, draft metadata, receipts or cross-thread lookups.
export function previewQuestions(messages: DotLine[]) {
  return messages
    .filter((m) => m.user && !m.sensitive && m.privateRevision === undefined && !personalRequest(m.text))
    .map((m) => m.text)
}

// A verbal promise cannot schedule anything. When the model returned
// only text, offer a review iff two independent paths agree on the single
// date/minute, a unique device and an explicit action. Never repair a
// changed task, a failed transport, or a conflicting provider proposal.
export function timedReview(prompt: string, proposal: Proposal, data: Dashboard) {
  // First-time users can review a draft before enabling the scheduler.
  // Only the signed publication endpoint can start it.
  if (
    proposal.tool !== 'reply' ||
    !proposal.clockReference ||
    !proposal.plannedAt ||
    !data.tools.inventory ||
    !data.tools.dot ||
    !data.tools.enabled ||
    !Number.isFinite(Date.parse(proposal.plannedAt))
  )
    return
  const current = { ...data, now: proposal.plannedAt }
  const draft = localRoutine(prompt, current)
  if (
    !draft ||
    typeof draft === 'string' ||
    draft.repeat !== 'once' ||
    draft.date !== proposal.clockReference.date ||
    draft.actions.length !== 1
  )
    return
  const action = draft.actions[0]
  if (
    action.minute !== proposal.clockReference.minute ||
    !data.items.some((i) => i.id === action.itemId && i.schedulable) ||
    safeRoutineMismatch(prompt, current, draft)
  )
    return
  return draft
}
