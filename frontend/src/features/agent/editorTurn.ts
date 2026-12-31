import { ApiError, type ButlerParseResult } from '../../api/client'
import { capturePlanGuard } from '../../api/planSession'
import type { AssistantScope } from './AgentProvider'
import { editorSession, workingScene, type EditorReview, type CanvasEdit } from './editorActions'
import { acceptProposal, carryProposal, discussionFocus, workForTurn, type WorkFocus } from './spatialIntent'
import { isMovement, matchingItems, type Turn } from './movement'
import {
  describePlace,
  endControlFocus,
  liveFocus,
  placeFor,
  markObserved,
  type Landing,
  type PlacementContext,
} from './workMemory'
import { isDirectMaterial } from '../plan/materials'
import { bindingIntent, isIdentity, type ScanRequest } from './bindingIntent'
import {
  deviceRequest,
  lacksControlInstruction,
  modelControlTarget,
  resolveDeviceTurn,
  type ControlQuestion,
} from './controlDialogue'

export type Offer = ReturnType<typeof carryProposal> | ControlQuestion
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
  | { notice: string; historyText?: string }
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
  const { id: userId, householdId, accessRevision } = o.scope.user
  const session = JSON.stringify([o.session, userId, householdId, accessRevision])
  const question = o.pending && 'kind' in o.pending ? o.pending : undefined
  const pending = acceptProposal(o.pending && !('kind' in o.pending) ? o.pending : undefined, o.text, scene, o.session)
  o.propose(undefined)
  const follow = question?.resume(o.text, session, scene, o.focus)
  if (follow && 'notice' in follow) {
    o.remember(endControlFocus(o.focus))
    return follow
  }
  const request = pending || follow ? undefined : deviceRequest(o.scope, scene, o.text, o.focus)
  if (request && 'notice' in request) {
    o.remember(o.focus?.place ? endControlFocus(o.focus) : undefined)
    // A term we do not recognize might be a general question. Preserve a
    // conversational answer without treating an older focus as its target.
    if (request.askModel) {
      const answer = await o.send({})
      o.signal.throwIfAborted()
      if (answer.status === 'answer' && !answer.edit && !answer.actions?.length && !answer.confirmationToken)
        return { answer }
    }
    return { notice: request.notice }
  }
  let work = workForTurn(scene, o.text, o.focus, o.history)
  const deviceId = request?.itemId ?? follow?.itemId
  if (deviceId) {
    work = { id: deviceId, selection: scene.selectedId, place: o.focus?.id === deviceId ? o.focus.place : undefined }
  } else if (work && !pending && !isMovement(o.text) && !matchingItems(o.text, scene.items).length) {
    // Keep descriptive layout memory across small talk, but do not let
    // a later bare switch instruction silently reuse an old device.
    work = endControlFocus(work)
  }
  const record = (id: string, applied = false, edit?: CanvasEdit, to?: Landing) => {
    const was = work?.id === id ? work.place : undefined
    let place = edit ? placeFor(scene, edit, 'requested') : was
    if (applied && place) place = { ...place, phase: 'applied' }
    work = { id, selection: applied && !edit ? id : scene.selectedId, ...(place ? { place } : {}) }
    if (applied && place) work = markObserved(scene, work, to)
    if (!o.signal.aborted) o.remember(liveFocus(work))
  }
  o.remember(liveFocus(work))
  // A safety refusal also has status "answer". It is final for this turn,
  // including when a local interpretation could otherwise supply a value.
  const refused = (answer: ButlerParseResult) => {
    o.remember(endControlFocus(work))
    return { notice: answer.reply?.trim() || '这次没有执行控制。请重新说明设备和操作。' }
  }
  const hints = (): RequestHints => {
    const focusItem = scene.items.findIndex((i) => i.id === work?.id) + 1 || undefined
    const placementContext = request || follow ? undefined : describePlace(scene, work)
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
    if (request || follow) {
      if (!active() || !o.scope.canEdit || o.scope.user.role !== 'admin')
        return { notice: '画布或权限已变化，请重新核对设备。' }
      const answer = request && request.mode !== 'read' ? await o.send(hints()) : undefined
      o.signal.throwIfAborted()
      if (answer?.controlBlocked) return refused(answer)
      if (!active()) return { notice: '画布已变化，未操作设备。请重新核对。' }
      if (request?.unpaired) {
        if (request.mode === 'read' || !o.scope.openMijiaBinding)
          return { notice: '米家台灯尚未绑定，无法读取或控制。' }
        if (answer?.edit?.item && answer.edit.item !== request.index)
          return { notice: '设备不一致，未发起绑定或控制。' }
        const binding = bindingIntent(o.text, o.scope.items, { op: 'control', item: request.index }, o.scope.plan.rooms)
        if (binding && !binding.clarification) return { binding }
        return { notice: binding?.clarification ?? '请先在物品详情中绑定米家台灯。' }
      }
      const plan = follow ?? (await resolveDeviceTurn(request!, scene, o.text, session, active, o.signal, answer))
      o.signal.throwIfAborted()
      if ('notice' in plan) {
        if (plan.question) o.propose(plan.question)
        return { notice: plan.notice, historyText: plan.historyText }
      }
      const review = await editor.edit(plan.edit, plan.prompt, [], work?.id, work)
      if (typeof review === 'string' || review.kind !== 'control') throw Error('没有生成设备确认卡，请重新核对。')
      return { review }
    }
    const answer = await o.send(hints())
    o.signal.throwIfAborted()
    // The server also disables immediate control for ordinary conversation.
    // Preserve the subject of a read-only clarification and its source badge.
    // A blocked reply cannot carry a write or a signed device proposal.
    if (
      answer.controlBlocked &&
      (answer.edit || answer.actions?.length || answer.confirmationToken || answer.status !== 'answer')
    )
      return refused(answer)
    if ((answer.edit?.op === 'control' || answer.actions?.length) && lacksControlInstruction(o.text))
      return { notice: '这次没有明确的即时控制指令，未操作设备。' }
    if (answer.edit?.op === 'control') {
      const target = modelControlTarget(scene, o.text, answer.edit, o.focus)
      if (target && 'notice' in target) return target
      if (target) {
        work = {
          id: target.id,
          selection: scene.selectedId,
          place: o.focus?.id === target.id ? o.focus.place : undefined,
        }
        o.remember(liveFocus(work))
      }
    }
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
      o.remember(liveFocus(work))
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
