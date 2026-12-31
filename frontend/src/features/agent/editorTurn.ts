import { ApiError, type ButlerParseResult } from '../../api/client'
import { capturePlanGuard } from '../../api/planSession'
import type { AssistantScope } from './AgentProvider'
import { editorSession, workingScene, type EditorReview, type CanvasEdit } from './editorActions'
import { acceptProposal, carryProposal, discussionFocus, workForTurn, type WorkFocus } from './spatialIntent'
import type { Turn } from './movement'
import { describePlace, placeFor, markObserved, type Landing, type PlacementContext } from './workMemory'
import { isDirectMaterial } from '../plan/materials'
import { bindingIntent, isIdentity, type ScanRequest } from './bindingIntent'

export type Offer = ReturnType<typeof carryProposal>
export type RequestHints = { focusItem?: number; placementContext?: PlacementContext; toolFeedback?: string }
type Options = {
  scope: AssistantScope
  text: string
  history: Turn[]
  session: string
  signal: AbortSignal
  focus?: WorkFocus
  remember: (focus?: WorkFocus) => void
  propose: (p: Offer) => void
  pending?: Offer
  send: (hints: RequestHints) => Promise<ButlerParseResult>
  saving: () => void
}
type TurnResult =
  | { answer: ButlerParseResult }
  | { notice: string }
  | { review: EditorReview }
  | { binding: ScanRequest }

export function clientFeedback(error: unknown, toolAttempted: boolean) {
  if (!(error instanceof Error) || error instanceof DOMException || error instanceof TypeError) return
  if (error instanceof ApiError) {
    if (error.status !== 422 && (!toolAttempted || ![400, 404].includes(error.status))) return
  } else if (!toolAttempted || error.constructor !== Error) return
  const msg = error.message.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()
  if (
    !msg ||
    /https?:|[a-z0-9_-]{32,}|密钥|密码|凭据|令牌|token|secret|cookie|authorization|sk-|stack|SQL|\\|bearer|api[ _-]?key|password|data:image|\b(?:\d{1,3}\.){3}\d{1,3}\b|[\w.+-]+@[\w.-]+\.[a-z]+/i.test(
      msg,
    )
  )
    return
  return Array.from(msg).slice(0, 400).join('')
}

// This loop has at most one mutation and one read-only explanation. A failed
// explanation cannot feed an action back into the tool dispatcher.
export async function editorTurn(o: Options): Promise<TurnResult> {
  const scene = workingScene(o.scope)
  const active = capturePlanGuard()
  const pending = acceptProposal(o.pending, o.text, scene, o.session)
  o.propose(undefined)
  let work = workForTurn(scene, o.text, o.focus, o.history)
  const record = (id: string, applied = false, edit?: CanvasEdit, to?: Landing) => {
    const was = work?.id === id ? work.place : undefined
    let place = edit ? placeFor(scene, edit, 'requested') : was
    if (applied && place) place = { ...place, phase: 'applied' }
    work = { id, selection: applied && !edit ? id : scene.selectedId, ...(place ? { place } : {}) }
    if (applied && place) work = markObserved(scene, work, to)
    if (!o.signal.aborted) o.remember(work)
  }
  o.remember(work)
  const hints = (): RequestHints => {
    const focusItem = scene.items.findIndex((i) => i.id === work?.id) + 1 || undefined
    const placementContext = describePlace(scene, work)
    return { focusItem, ...(placementContext ? { placementContext } : {}) }
  }
  const editor = editorSession(o.scope, o.signal, true, record)
  let attempted = false
  try {
    if (pending) {
      attempted = true
      o.saving()
      const result = await editor.edit(pending.edit, pending.prompt, o.history, pending.itemId)
      if (typeof result !== 'string') throw Error('这项操作需要单独确认。')
      return { notice: result }
    }
    const answer = await o.send(hints())
    o.signal.throwIfAborted()
    const binding = bindingIntent(o.text, o.scope.items, answer.edit, o.scope.plan.rooms)
    if (binding?.clarification) return { notice: binding.clarification }
    if (binding) {
      if (!active()) return { notice: '画布已更新，未发起绑定。请重新选择物品。' }
      if (!o.scope.openMijiaBinding)
        return { notice: '本次部署没有开放米家扫码。可以先编辑户型，待管理员启用米家后再绑定。' }
      return { binding }
    }
    if (answer.edit?.op === 'control' && isIdentity(o.scope.items[(answer.edit.item ?? 0) - 1]?.typeKey ?? '')) {
      attempted = true
      throw Error('这台传感器只关联了设备身份，尚未接入实时读数，也不支持控制。')
    }
    if (
      answer.edit?.op === 'addItem' &&
      o.scope.types.some((t) => t.key === answer.edit?.typeKey && !isDirectMaterial(t))
    ) {
      attempted = true
      throw Error('没有扫码绑定，未添加米家真机。')
    }
    if (!answer.edit) {
      if (answer.status === 'answer' && !answer.actions?.length) {
        const subject =
          answer.subject && active() ? discussionFocus(scene, o.text, answer.reply, answer.subject, work) : undefined
        if (subject) o.remember(subject)
        else if (!work?.inferred) o.propose(carryProposal(scene, o.text, answer.reply, work?.id, active, o.session))
      }
      return { answer }
    }
    attempted = true
    o.saving()
    const outcome = await editor.edit(answer.edit, o.text, o.history, work?.id, work)
    if (typeof outcome !== 'string') return { review: outcome }
    return { answer: { ...answer, reply: outcome } }
  } catch (error) {
    const toolFeedback = clientFeedback(error, attempted)
    if (!toolFeedback || !editor.mayExplain()) throw error
    // The companion may explain the same obstacle, never reinterpret it
    // as a different subject or use it as permission for a second write.
    if (work?.place?.phase === 'requested') {
      work = { ...work, place: { ...work.place, phase: 'blocked' } }
      o.remember(work)
    }
    try {
      const answer = await o.send({ ...hints(), toolFeedback })
      o.signal.throwIfAborted()
      if (answer.status === 'answer' && !answer.edit && !answer.actions?.length && answer.reply?.trim() && active())
        return { answer }
    } catch {
      o.signal.throwIfAborted()
    }
    return { notice: '这次没有执行更改。' + toolFeedback + ' 可以接着调整要求。' }
  }
}
