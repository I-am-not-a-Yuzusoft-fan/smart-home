import CanvasReview, { takeCanvasShot, wantsCanvasReview, type CanvasShot } from '../agent/CanvasReview'
import SkillPicker from '../agent/SkillPicker.tsx'
import { isHomeCheck } from '../agent/client.ts'
import { dashboardTick } from '../agent/polling'
import { sharedRequest, resolveShared, saveMemory } from '../agent/householdFacts'
import DecisionActions from '../agent/DecisionActions.tsx'
import EditorToolbar from '../agent/EditorToolbar.tsx'
import { editorSession, type Attachment, type EditorReview } from '../agent/editorActions.ts'
import { BindingCard } from '../agent/BindingCard'
import { bindingSummary, type ScanRequest } from '../agent/bindingIntent'
import { capturePlanGuard } from '../../api/planSession'
import { editorTurn, type Offer, type RequestHints } from '../agent/editorTurn.ts'
import { decodeFocus, type WorkFocus } from '../agent/spatialIntent.ts'
import { endControlFocus, liveFocus } from '../agent/workMemory.ts'
import { isAgentUndo } from '../agent/movement.ts'
import { withdrawnRequest, withdrawalNotice } from '../agent/spokenTurn'
import { editorContext } from '../agent/editorContext.ts'
import { useThread, safeLines, contextTurns, recentTurns, visibleMessages, retentionNotice } from './sessionChat.ts'
import { randomId } from '../../lib/randomId.ts'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranscriptWindow } from './useTranscriptWindow.tsx'
import { useAssistantScope } from '../agent/AgentProvider.tsx'
import { lazy, Suspense } from 'react'
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  Cpu,
  FolderUp,
  Info,
  Lightbulb,
  Loader2,
  MessageSquare,
  RotateCcw,
  Send,
  Settings2,
  Sparkles,
  Square,
  Trash2,
  X,
  XCircle,
} from 'lucide-react'
import { PopoverContent } from '../../components/ui/popover.tsx'
import type { mascotLayout } from './layout.ts'
import { ChatModels, useChatModels } from './ChatModels.tsx'
import ModelSettings from './ModelSettings.tsx'
import ExternalReview from './ExternalReview.tsx'
import { toast } from 'sonner'
import {
  dismissButlerSuggestion,
  providerLabels,
  type ModelProvider,
  type ButlerModelStatus,
  executeButler,
  listButlerSuggestions,
  parseButler,
  type ButlerHabitReport,
  type ButlerParseResult,
} from '../../api/client.ts'
import { useLiveStore } from '../../store/liveState.ts'
import {
  blockedReason,
  closePending,
  parsePermissions,
  previousReading,
  reviewActions,
  type ReviewedActions,
} from './approval.ts'
import type { MascotEvent } from './director.ts'
import type { LoadedSakuraPack } from './sakuraImport.ts'

const conversationKey = (scope: string) => `smarthome:butler-conversation-v3:${scope}`
function getConversationId(scope: string) {
  try {
    const key = conversationKey(scope)
    const existing = sessionStorage.getItem(key)
    if (existing) return existing
    const id = randomId()
    sessionStorage.setItem(key, id)
    return id
  } catch {
    return randomId()
  }
}

type ChatMessage = {
  historyText?: string
  privateRevision?: number
  id: string
  role: 'user' | 'assistant'
  text: string
  createdAt: number
  model?: string
  source?: ModelProvider | 'keyword-fallback'
  externalApproved?: boolean
  parseResult?: ButlerParseResult
  utterance?: string
  preview?: ReviewedActions
  outcome?: string
  execStatus?: 'ok' | 'partial' | 'rejected' | 'error'
  executed?: boolean
  cancelled?: boolean
}

export function rejectAction(messages: ChatMessage[], msgId: string) {
  return messages.map((msg) => (msg.id === msgId ? closePending([msg], '已拒绝，未执行。')[0] : msg))
}

type Props = {
  layout: ReturnType<typeof mascotLayout>['panel']
  live2d?: boolean
  modelName?: string
  open: boolean
  userId?: string
  storageScope?: string
  restricted?: boolean
  onInspect?: (id: string) => void
  onClose: () => void
  onMascotEvent: (ev: MascotEvent) => void
  pack: LoadedSakuraPack | null
  onImportFolder: (files: FileList) => Promise<void>
  onClearPack: () => Promise<void>
}

function assistantExplanation(error: unknown) {
  if (error instanceof DOMException || error instanceof TypeError || !(error instanceof Error))
    return '这次没有收到完整回复。可以继续刚才的话题，若已提交操作请先核对画布或设备状态。'
  const message = error.message.replace(/[\r\n]+/g, ' ').slice(0, 400)
  if (/未给出|指令与画布|不匹配|不符/.test(message))
    return '我还没能把你的描述对应到画布上的具体物品，暂时没有修改。可以补充它所在的房间，或让我看一下画布。'
  if (/请求失败|模型未返回|回复格式/.test(message)) return message + ' 对话还在，稍后可以接着说。'
  return message || '我还没有完成这一步。可以继续补充要求。'
}

const AgentPanel = lazy(() => import('../agent/AgentPanel.tsx'))
type AssistantMode = 'ai' | 'dot'
export default function ButlerPanel({
  layout,
  live2d = false,
  modelName: characterName,
  open,
  userId,
  storageScope = userId?.trim() || 'anon',
  restricted,
  onInspect,
  onClose,
  onMascotEvent,
  pack,
  onImportFolder,
  onClearPack,
}: Props) {
  const scope = useAssistantScope()
  const [selectedMode, setMode] = useState<AssistantMode>('ai')
  const mode = scope && !restricted ? selectedMode : 'ai'
  const [settings, setSettings] = useState(false)
  const [tab, setTab] = useState<'chat' | 'habits'>('chat')
  const canUseModel = !!userId?.trim() && !restricted
  const models = useChatModels(canUseModel ? userId : undefined, storageScope, open, scope?.user.role === 'admin')
  const { route, thread } = models
  const [messages, updateMessages, retention] = useThread<ChatMessage[]>(thread + ':assistant', safeLines)
  const setMessages: typeof updateMessages = (next) =>
    updateMessages((prev) => visibleMessages(typeof next === 'function' ? next(prev) : next))
  const notice =
    mode === 'dot'
      ? retentionNotice(models.dotRetention, route.dot?.messages.length ?? 0, route.dot?.history.length ?? 0)
      : retentionNotice(retention, messages.length, 0)
  const [focus, remember] = useThread<WorkFocus | undefined>(thread + ':focus', decodeFocus)
  // A single in-memory follow-up can refer to placement or a device
  // clarification. Neither pending choice is restored from chat history.
  const pendingOffer = useRef<Offer>(undefined)
  const endControlTopic = () => {
    pendingOffer.current = undefined
    remember(endControlFocus)
  }
  const [conversation, setConversation] = useState(() => ({ thread, id: getConversationId(thread) }))
  if (conversation.thread !== thread) setConversation({ thread, id: getConversationId(thread) })
  const conversationId = conversation.id
  const [tool, setTool] = useState<'trace' | 'memory'>()
  const [noteReview, setNoteReview] = useState<{
    revision: number
    draft: Parameters<typeof saveMemory>[2]
    text: string
  }>()
  const note = noteReview?.revision === scope?.tick?.revision ? noteReview : undefined
  const editorOpen = open && !!scope && mode === 'ai'
  // The popover defers outside-click handling until after the click. A rejected
  // scene review has already unmounted its button by then, so remember the
  // original event instead of relying on a detached element's ancestors.
  const scenePointer = useRef<Event | null>(null)
  const keepScenesOpen = open && !!scope && !restricted
  useEffect(() => {
    if (!keepScenesOpen) return
    const capture = (event: PointerEvent) => {
      scenePointer.current =
        event.target instanceof Element && event.target.closest('[data-dot-routines]') ? event : null
    }
    document.addEventListener('pointerdown', capture, true)
    return () => {
      scenePointer.current = null
      document.removeEventListener('pointerdown', capture, true)
    }
  }, [keepScenesOpen])
  const controller = useRef<AbortController | null>(null)
  const [shot, setShot] = useState<CanvasShot>()
  const [reviewEdit, setReviewEdit] = useState<EditorReview & { session: number; prompt: string }>()
  const [binding, setBinding] = useState<{
    request: ScanRequest
    imported?: ScanRequest[]
    current: () => boolean
    session: number
    opening: boolean
  }>()
  const bindingActive = useRef<ScanRequest | undefined>(undefined)
  useEffect(() => {
    bindingActive.current = undefined
    setBinding(undefined)
  }, [mode, route.session, storageScope])
  const confirmingEdit = useRef(false)
  const [minimized, setMinimized] = useState(false)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const drag = useRef<
    | { x: number; y: number; left: number; top: number; width: number; height: number; startX: number; startY: number }
    | undefined
  >(undefined)
  useEffect(() => {
    const reset = () => setOffset({ x: 0, y: 0 })
    window.addEventListener('resize', reset)
    return () => window.removeEventListener('resize', reset)
  }, [])
  useEffect(() => {
    setReviewEdit(undefined)
    setNoteReview(undefined)
    // Switching modes or re-authorizing can retain the same layout thread.
    // The previous device is no longer the implicit target of a short command.
    endControlTopic()
    setShot(undefined)
    setTool(undefined)
    if (!open) {
      setMinimized(false)
      setOffset({ x: 0, y: 0 })
    }
    return () => controller.current?.abort()
  }, [open, mode, route.session, storageScope])
  useEffect(() => {
    if (tool || settings || tab !== 'chat') endControlTopic()
  }, [tool, settings, tab])
  const append = (text: string, error = false, historyText?: string) =>
    setMessages((prev) => [
      ...prev,
      {
        id: randomId(),
        role: 'assistant',
        createdAt: Date.now(),
        text,
        historyText,
        execStatus: error ? 'error' : undefined,
      },
    ])
  const openBinding = () => {
    if (!binding || binding.opening || bindingActive.current) return
    if (!scope?.openMijiaBinding || !binding.current() || binding.session !== route.session) {
      setBinding(undefined)
      append('画布或授权已经更新，没有发起扫码。请重新选择设备。')
      return
    }
    const { request } = binding
    bindingActive.current = request
    setBinding({ ...binding, opening: true })
    scope.openMijiaBinding({
      itemId: request.itemId,
      typeKey: request.typeKey,
      point: request.point,
      onFinish: (item, online) => {
        if (bindingActive.current !== request) return
        bindingActive.current = undefined
        const rest = item && binding.imported?.filter((entry) => entry !== request)
        setBinding(
          rest?.length
            ? { request: rest[0], imported: rest, current: capturePlanGuard(), session: route.session, opening: false }
            : undefined,
        )
        if (item) remember(liveFocus({ id: item.id, selection: item.id }))
        append(bindingSummary(item, online))
      },
    })
  }
  const resolveEdit = async (approve: boolean) => {
    if (!reviewEdit || confirmingEdit.current || sending || executingId) return
    setReviewEdit(undefined)
    if (!approve) {
      endControlTopic()
      append('已取消，未执行。')
      return
    }
    if (!route.direct || route.session !== reviewEdit.session) {
      append('本次授权已变化，请重新下达指令。', true)
      return
    }
    confirmingEdit.current = true
    setSendingMode('executing')
    setSending(true)
    try {
      const result = await reviewEdit.apply()
      append(
        result,
        false,
        reviewEdit.kind === 'control' ? '设备操作经本人确认，已收到执行回执。当前状态请重新读取。' : undefined,
      )
    } catch (e) {
      append(e instanceof Error ? e.message : '执行失败，请核对当前状态。', true)
    } finally {
      confirmingEdit.current = false
      setSendingMode(null)
      setSending(false)
    }
  }
  const [toolBusy, setToolBusy] = useState(false)
  const [previewQuestion, setPreviewQuestion] = useState<string>()
  const inFlight = useRef(false)
  const [input, setInput] = useState('')
  const [sending, setSending] = useState(false)
  const [sendingMode, setSendingMode] = useState<'local' | 'external' | 'saving' | 'executing' | null>(null)
  // Cancellation ends before any mutation. Once a write is sent we always wait for its receipt.
  const waitingModel = useRef<AbortController | null>(null)
  const stopThinking = () => {
    const request = waitingModel.current
    if (!request || request.signal.aborted) return
    request.abort()
    endControlTopic()
    append('已停止等待，未执行操作。已发送给模型的内容无法撤回。')
  }
  const [executingId, setExecutingId] = useState<string | null>(null)
  const [reviewedId, setReviewedId] = useState<string>()
  const connected = useLiveStore((s) => s.connected)
  const states = useLiveStore((s) => (open ? s.states : undefined))
  const pending = messages.find((m) => m.preview && !m.executed && !m.cancelled)
  useEffect(() => {
    if (!pending) return
    const discard = (outcome: string) =>
      setMessages((prev) => prev.map((m) => (m.id === pending.id ? { ...m, cancelled: true, outcome } : m)))
    if (executingId) return
    if (!open || !connected || mode !== 'ai') {
      discard('计划已失效，请重新输入。')
      return
    }
    const timer = window.setTimeout(
      () => discard('确认已过期，请重新输入。'),
      Math.max(0, pending.createdAt + 300_000 - Date.now()),
    )
    return () => window.clearTimeout(timer)
  }, [open, connected, pending, executingId, mode])
  const [habitReport, setHabitReport] = useState<ButlerHabitReport | null>(null)
  const [loadingHabits, setLoadingHabits] = useState(false)

  const inputRef = useRef<HTMLTextAreaElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const transcript = useTranscriptWindow(messages, scope?.tick?.revision, listRef, thread)
  // The message pane is remounted after restoring a session or leaving a
  // preview. The messages themselves need not have changed in either case.
  const attachLog = useCallback((el: HTMLDivElement | null) => {
    listRef.current = el
    if (!el) return
    el.scrollTop = el.scrollHeight
    // A card or mobile keyboard can shrink the pane after the receipt
    // rendered. Keep the last line visible unless reading older messages.
    if (typeof ResizeObserver === 'undefined') return
    let atBottom = true
    const track = () => {
      atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 8
    }
    const resize = new ResizeObserver(() => {
      if (atBottom) el.scrollTop = el.scrollHeight
    })
    el.addEventListener('scroll', track)
    resize.observe(el)
    return () => {
      resize.disconnect()
      el.removeEventListener('scroll', track)
      if (listRef.current === el) listRef.current = null
    }
  }, [])
  const [importing, setImporting] = useState(false)
  const folderInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    setInput('')
    setPreviewQuestion(undefined)
    setReviewedId(undefined)
  }, [thread])

  useLayoutEffect(() => {
    if (open && listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight
    }
  }, [messages, open, tab, sending, minimized, mode])

  const loadHabits = useCallback(async () => {
    setLoadingHabits(true)
    try {
      const report = await listButlerSuggestions()
      setHabitReport(report)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '读取习惯建议失败')
    } finally {
      setLoadingHabits(false)
    }
  }, [])

  useEffect(() => {
    if (!open) {
      setSettings(false)
      setPreviewQuestion(undefined)
      setTab('chat')
      return
    }
    if (!restricted && tab === 'habits') void loadHabits()
  }, [open, tab, restricted, loadHabits])

  const sendUtterance = async (
    rawText: string,
    clarifyItemId?: string,
    approvedQuestion?: string,
    target?: ButlerModelStatus,
    attachments?: Attachment,
    revising?: string,
    image?: CanvasShot,
  ) => {
    const text = rawText.trim()
    if (
      !text ||
      binding ||
      inFlight.current ||
      sending ||
      executingId ||
      (reviewEdit && !revising) ||
      confirmingEdit.current
    )
      return
    if (models.review || models.loading || note) return
    // A withdrawal ends a proposal, not the chat or an existing routine.
    // Intercept before sending attachments, selecting tools or contacting a provider.
    const original = revising ?? text
    if (withdrawnRequest(original)) {
      pendingOffer.current = undefined
      remember(undefined)
      setPreviewQuestion(undefined)
      setReviewedId(undefined)
      setShot(undefined)
      setInput('')
      setMessages((prev) => [
        ...closePending(prev, '已收回这次请求。'),
        { id: randomId(), role: 'user', text: original, createdAt: Date.now() },
        { id: randomId(), role: 'assistant', text: withdrawalNotice, createdAt: Date.now() },
      ])
      return
    }
    const checkHome = !image && !revising && !attachments && !clarifyItemId && !!scope && isHomeCheck(text)
    const shared =
      !checkHome && !image && !revising && !attachments && !clarifyItemId && !approvedQuestion && scope && !restricted
        ? sharedRequest(text, messages, route.dot?.publishedRoutineId)
        : undefined
    const direct = route.direct && canUseModel && !checkHome && !shared
    if (shared || checkHome || image) endControlTopic()
    if (direct && (!route.target?.configured || clarifyItemId || approvedQuestion)) {
      toast.error('请在全程 AI 中重新输入问题。')
      return
    }
    if (
      image &&
      (!image.jpeg ||
        !image.current() ||
        image.session !== route.session ||
        !direct ||
        !route.canvas ||
        !route.target?.vision ||
        !scope?.canEdit)
    ) {
      setShot(undefined)
      append('这次没有发送图片。画布或授权已经更新，请重新查看画布。')
      return
    }
    if (
      !image &&
      !revising &&
      !attachments &&
      direct &&
      route.canvas &&
      route.target?.vision &&
      scope &&
      wantsCanvasReview(text)
    ) {
      endControlTopic()
      setShot(takeCanvasShot(scope, text, route.session))
      return
    }
    setShot(undefined)
    const destination = direct ? route.target : target
    const permissions = direct
      ? { allowExternalLLM: true, forceFallback: false }
      : parsePermissions(canUseModel, text, approvedQuestion, clarifyItemId)
    const superseded = '已由新指令替代，未执行。'
    const turns = direct ? contextTurns(closePending(messages, superseded), text, destination?.historyBytes) : []
    if (approvedQuestion !== undefined && !permissions.allowExternalLLM) {
      setPreviewQuestion(undefined)
      toast.error('内容或权限已变化，请重新核对后发送。')
      return
    }
    const offer = pendingOffer.current
    pendingOffer.current = undefined
    inFlight.current = true
    setPreviewQuestion(undefined)
    setReviewedId(undefined)
    setMessages((prev) => closePending(prev, superseded))
    setSending(true)
    setSendingMode(attachments ? 'saving' : permissions.allowExternalLLM ? 'external' : 'local')
    if (!clarifyItemId) {
      setInput('')
      setMessages((prev) => [
        ...prev,
        {
          id: `u-${Date.now()}`,
          role: 'user',
          text: revising ?? text,
          createdAt: Date.now(),
          privateRevision: shared ? (scope?.tick?.revision ?? -1) : undefined,
        },
      ])
    }
    onMascotEvent({ type: 'BUTLER_THINKING' })

    try {
      controller.current?.abort()
      const task = new AbortController()
      controller.current = task
      if (shared && scope) {
        const fresh = await scope.client.dashboard(task.signal)
        if (task.signal.aborted) return
        scope.publish(dashboardTick(fresh))
        const result = resolveShared(shared, fresh, scope.user.accessRevision)
        if (result.draft) setNoteReview({ revision: fresh.revision, draft: result.draft, text: result.text })
        else
          setMessages((prev) => [
            ...prev,
            {
              id: randomId(),
              role: 'assistant',
              text: result.text,
              createdAt: Date.now(),
              privateRevision: fresh.revision,
            },
          ])
        onMascotEvent({ type: 'BUTLER_REPLY', mood: '中性', bubble: '请在聊天中核对。' })
        return
      }
      if (checkHome && scope) {
        const report = await scope.client.checkup(task.signal)
        if (!task.signal.aborted) {
          setMessages((prev) => [
            ...prev,
            {
              id: randomId(),
              role: 'assistant',
              text: report.text,
              createdAt: Date.now(),
              privateRevision: report.revision,
            },
          ])
          onMascotEvent({ type: 'BUTLER_REPLY', mood: '中性', bubble: '已完成只读检查，请在聊天中核对。' })
        }
        return
      }
      const full = !!(direct && route.canvas && scope?.user.role === 'admin')
      const editor = scope && scope.user.role === 'admin' ? editorSession(scope, task.signal, full) : undefined
      if (editor && scope && attachments) {
        remember(undefined)
        const result = await editor.attach(attachments, text)
        if (!task.signal.aborted) {
          if (typeof result === 'string') append(result)
          else {
            append(result.notice)
            if (result.scans.length && scope.openMijiaBinding) {
              setBinding({
                request: result.scans[0],
                imported: result.scans,
                current: capturePlanGuard(),
                session: route.session,
                opening: false,
              })
            } else if (result.scans.length) append('当前账户无法接入米家，请让本家庭管理员在素材库中扫码。')
          }
        }
        return
      }
      if (!image && editor && scope && isAgentUndo(text)) {
        if (!scope.canUndo) {
          endControlTopic()
          append('本页没有可撤回的助手编辑。手动修改和其他页面的内容会保留。')
          return
        }
        remember(undefined)
        const ok = await scope.undoAgent()
        append(ok ? '已撤回上一次助手编辑。' : '暂时无法撤回，请核对当前户型。', !ok)
        return
      }
      if (full && !scope?.canEdit) throw Error('请等待户型读取或保存完成。')
      if (
        !direct &&
        scope &&
        /^(?:请|帮我)?(?:画|绘制|移动|删除|拆除|新建|添加|布置|摆放)|(?:把|将).*(?:移|挪|搬|拆|删)/.test(text) &&
        !approvedQuestion
      ) {
        append('本地模式可控制设备和导入文件。编辑当前户型请在下方开启「全程 AI」。')
        setInput(text)
        return
      }
      const send = async (hints: RequestHints = {}) => {
        if (permissions.allowExternalLLM) {
          waitingModel.current = task
          setSendingMode('external')
        }
        try {
          return await parseButler(
            {
              utterance: text,
              conversationId,
              ...permissions,
              expectedProvider: destination?.provider,
              expectedModel: destination?.model,
              expectedPersonal: destination?.personal,
              expectedKeyRevision: destination?.keyRevision,
              ...(direct
                ? {
                    direct: true,
                    shareDevices: route.devices,
                    history: turns,
                    fullEditor: full,
                    ...hints,
                    ...(image ? { canvasImage: image.jpeg, canvasImageConsent: true } : {}),
                    canvas: full && scope ? editorContext(scope, true) : undefined,
                  }
                : {}),
              clarifyItemId,
            },
            userId,
            AbortSignal.any([task.signal, AbortSignal.timeout(45000)]),
          )
        } finally {
          if (waitingModel.current === task) waitingModel.current = null
        }
      }
      let res: ButlerParseResult
      if (full && scope && !image) {
        // The provider sees the superseded card for context. Only the user's
        // new words can choose a replacement device operation.
        const instruction = reviewEdit?.kind === 'control' && revising ? revising : text
        const result = await editorTurn({
          scope,
          text: instruction,
          history: recentTurns(messages),
          session: String(route.session),
          signal: task.signal,
          focus,
          remember,
          pending: offer,
          propose: (p) => {
            pendingOffer.current = p
          },
          send,
          saving: () => setSendingMode('saving'),
        })
        if (task.signal.aborted) return
        if ('binding' in result) {
          setBinding({ request: result.binding, current: capturePlanGuard(), session: route.session, opening: false })
          return
        }
        if ('review' in result) {
          setReviewEdit({ ...result.review, session: route.session, prompt: instruction })
          return
        }
        if ('notice' in result) {
          append(result.notice, false, result.historyText)
          return
        }
        res = result.answer
      } else {
        res = await send()
        if (task.signal.aborted) return
        if (res.edit) throw Error('当前仅允许对话，画布没有改动。')
        if (image) {
          if (res.actions?.length || res.status !== 'answer') throw Error('画布复核只提供建议，没有执行操作。')
          res.reply =
            '画布复核 · ' + res.reply + (image.current() ? '' : '\n发送后画布已变化，以上内容对应刚才的截图。')
        }
      }

      setMessages((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: 'assistant',
          text: res.reply,
          createdAt: Date.now(),
          source: res.source,
          model: destination?.model,
          externalApproved: !direct && permissions.allowExternalLLM,
          parseResult: res,
          preview: res.status === 'confirm' ? reviewActions(res, useLiveStore.getState().states) : undefined,
          utterance: text,
        },
      ])
      onMascotEvent({ type: 'BUTLER_REPLY', mood: res.emotion, bubble: res.reply })
    } catch (e) {
      if (controller.current?.signal.aborted) return
      const msg = shared ? '暂时没有读到家庭记录，请稍后再查。' : assistantExplanation(e)
      setMessages((prev) => [
        ...prev,
        {
          id: `e-${Date.now()}`,
          role: 'assistant',
          text: msg,
          createdAt: Date.now(),
          externalApproved: !direct && permissions.allowExternalLLM,
        },
      ])
      onMascotEvent({ type: 'BUTLER_REPLY', mood: '中性', bubble: msg })
    } finally {
      onMascotEvent({ type: 'BUTLER_FINISHED' })
      waitingModel.current = null
      inFlight.current = false
      setSending(false)
      setSendingMode(null)
    }
  }

  const resolveNote = async (confirm: boolean) => {
    if (!scope || !note || inFlight.current) return
    const task = new AbortController()
    controller.current = task
    inFlight.current = true
    setSending(true)
    let response = '已拒绝，未保存。'
    try {
      if (confirm) {
        const next = await saveMemory(scope.client, note.revision, note.draft)
        if (task.signal.aborted) return
        scope.publish(dashboardTick(next))
        response = '已保存。智能助手和 Dot 都可以查询这条私人记录。'
      }
    } catch {
      response = '没有确认保存结果，请在 Dot 核对记录和权限。'
    } finally {
      if (!task.signal.aborted) {
        setNoteReview(undefined)
        append(response)
      }
      inFlight.current = false
      setSending(false)
    }
  }

  const handleConfirmExecute = async (msg: ChatMessage) => {
    const res = msg.parseResult
    if (!res || msg.cancelled || msg.executed || executingId || sending || (res.highRisk && reviewedId !== msg.id))
      return
    const live = useLiveStore.getState()
    const problem = blockedReason(res, msg.preview, live.states, live.connected, Date.now() - msg.createdAt)
    if (problem) {
      toast.error(problem)
      return
    }
    const finish = (outcome: string, execStatus: 'ok' | 'partial' | 'rejected' | 'error') =>
      setMessages((prev) =>
        prev.map((m) =>
          m.id === msg.id
            ? { ...m, executed: execStatus === 'ok', cancelled: execStatus !== 'ok', execStatus, outcome }
            : m,
        ),
      )
    setExecutingId(msg.id)
    try {
      const exec = await executeButler({
        actions: res.actions.map((a) => ({
          itemId: a.itemId,
          capabilityKey: a.capabilityKey,
          value: a.value,
        })),
        confirmedHighRisk: res.highRisk,
        conversationId,
        confirmationToken: res.confirmationToken,
      })
      const failures = (exec.results ?? [])
        .filter((r) => r.status !== 'ok')
        .map((r) => r.error)
        .filter(Boolean)
      const extra = [...new Set(failures)].filter((failure) => failure && !exec.reply.includes(failure))
      const status: 'ok' | 'partial' | 'rejected' =
        exec.status === 'ok' ? 'ok' : exec.status === 'partial' ? 'partial' : 'rejected'
      finish([exec.reply, ...extra].join(' · '), status)
      if (exec.status === 'ok') {
        toast.success(exec.reply)
        onMascotEvent({ type: 'COMMAND_OK', summary: exec.reply })
      } else {
        toast.error(exec.reply)
        onMascotEvent({ type: 'COMMAND_REJECTED', reason: exec.reply })
      }
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : '执行失败'
      finish(errMsg + '。请核对设备状态，原计划不会重发。', 'error')
      toast.error(errMsg)
      onMascotEvent({ type: 'COMMAND_REJECTED', reason: errMsg })
    } finally {
      setExecutingId(null)
    }
  }

  const handleCancelAction = (msgId: string) => {
    endControlTopic()
    setMessages((prev) => rejectAction(prev, msgId))
    onMascotEvent({ type: 'BUTLER_REPLY', mood: '中性', bubble: '好的，已取消本次操作。' })
  }

  const handleDismissHabit = async (key: string) => {
    try {
      await dismissButlerSuggestion(key)
      setHabitReport((prev) => (prev ? { ...prev, suggestions: prev.suggestions.filter((s) => s.key !== key) } : prev))
      toast.message('已不再提醒该条习惯建议')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '保存偏好失败')
    }
  }

  if (!open) return null

  return (
    <PopoverContent
      aria-label="智能管家对话"
      onInteractOutside={(e) => {
        if (
          bindingActive.current ||
          scenePointer.current === e.detail.originalEvent ||
          (e.target instanceof Element &&
            ((editorOpen && e.target.closest('main[data-agent-canvas]')) ||
              (keepScenesOpen && e.target.closest('[data-dot-routines]'))))
        )
          e.preventDefault()
      }}
      side={layout.side}
      sideOffset={scope && !restricted && !minimized ? layout.chatOffset : layout.sideOffset}
      data-expanded-chat={scope && !restricted && !minimized ? '' : undefined}
      collisionPadding={layout.collisionPadding}
      updatePositionStrategy="always"
      onOpenAutoFocus={(e) => {
        e.preventDefault()
        inputRef.current?.focus({ preventScroll: true })
      }}
      className={
        'pointer-events-auto flex flex-col overflow-hidden rounded-xl border border-border-default bg-bg-surface/95 p-0 shadow-2xl ' +
        (minimized ? '[&>:not([data-chat-handle])]:hidden' : '')
      }
      style={{
        backdropFilter: 'blur(var(--glass-blur, 14px))',
        translate: offset.x + 'px ' + offset.y + 'px',
        width: scope && !restricted && !minimized ? layout.chatWidth : layout.width,
        height: minimized
          ? 'auto'
          : scope
            ? 'min(660px, calc(100dvh - 24px), var(--radix-popover-content-available-height, 660px))'
            : layout.height,
      }}
    >
      {/* 头部 */}
      <div
        data-chat-handle=""
        className="flex shrink-0 cursor-move touch-none select-none items-center justify-between gap-2 border-b border-border-default px-3 py-2"
        onPointerDown={(e) => {
          if (e.button !== 0 || (e.target as Element).closest('button,input,select')) return
          const r = e.currentTarget.parentElement!.getBoundingClientRect()
          drag.current = {
            x: e.clientX,
            y: e.clientY,
            left: r.left,
            top: r.top,
            width: r.width,
            height: r.height,
            startX: offset.x,
            startY: offset.y,
          }
          e.currentTarget.setPointerCapture(e.pointerId)
        }}
        onPointerMove={(e) => {
          const d = drag.current
          if (!d || !e.currentTarget.hasPointerCapture(e.pointerId)) return
          setOffset({
            x: d.startX + Math.max(6 - d.left, Math.min(window.innerWidth - 6 - d.left - d.width, e.clientX - d.x)),
            y: d.startY + Math.max(6 - d.top, Math.min(window.innerHeight - 6 - d.top - d.height, e.clientY - d.y)),
          })
        }}
        onLostPointerCapture={() => {
          drag.current = undefined
        }}
        onDoubleClick={() => setOffset({ x: 0, y: 0 })}
        title="拖动移动窗口，双击复位"
      >
        <div className="flex items-center gap-2 min-w-0">
          <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-accent/15 text-accent">
            <Sparkles className="h-3.5 w-3.5" />
          </div>
          <div className="min-w-0">
            <div className="truncate text-xs font-semibold text-text-primary">
              {live2d ? '智能管家 · ' + (characterName ?? '夜乃樱') : (pack?.name ?? '智能管家 · 小樱')}
            </div>
            <p className="truncate text-[11px] text-text-muted">
              {models.loading
                ? '正在同步聊天模式'
                : mode === 'dot'
                  ? '私人记忆 · 住宅时区'
                  : route.direct
                    ? route.canvas
                      ? '全程 AI · 可编辑画布'
                      : '全程 AI · 可控制设备'
                    : scope
                      ? '本地控制与导入'
                      : canUseModel
                        ? '默认本地解析'
                        : '仅本地解析'}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {canUseModel && !previewQuestion && (
            <button
              type="button"
              onClick={() => (scope ? scope.open() : setSettings((v) => !v))}
              disabled={sending || toolBusy || !!executingId || models.review || !!reviewEdit || !!binding}
              aria-pressed={settings}
              aria-label={scope ? '工具权限' : '模型密钥'}
              title={scope ? '工具权限' : '模型密钥'}
              className="flex h-7 items-center gap-1 rounded-md border border-border-default px-2 text-[11px] hover:bg-bg-subtle aria-pressed:text-accent"
            >
              <Settings2 className="h-3.5 w-3.5" />
              {scope ? '工具权限' : '密钥'}
            </button>
          )}
          {canUseModel && mode === 'ai' && !previewQuestion && (
            <>
              <button
                type="button"
                disabled={importing}
                onClick={() => folderInputRef.current?.click()}
                title="导入 Live2D Cubism 模型文件夹（含 .model3.json）或立绘包"
                aria-label="导入角色文件夹"
                className="flex h-7 items-center gap-1 rounded-md border border-border-default bg-bg-app px-1.5 text-[11px] text-text-secondary hover:bg-bg-subtle"
              >
                {importing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <FolderUp className="h-3.5 w-3.5" />}
                <span className="max-[359px]:hidden">{importing ? '导入中' : 'Live2D'}</span>
              </button>
              <input
                ref={folderInputRef}
                type="file"
                multiple
                // @ts-expect-error webkitdirectory is supported by Chromium/WebKit/Gecko
                webkitdirectory=""
                className="hidden"
                onChange={async (e) => {
                  const files = e.target.files
                  if (!files || files.length === 0) return
                  setImporting(true)
                  try {
                    await onImportFolder(files)
                  } finally {
                    setImporting(false)
                    e.target.value = ''
                  }
                }}
              />

              {(live2d ? characterName : pack?.source === 'indexeddb') ? (
                <button
                  type="button"
                  disabled={importing}
                  onClick={() => {
                    if (window.confirm('清除当前导入的角色并恢复默认形象？')) void onClearPack()
                  }}
                  title={live2d ? '清除缓存并恢复默认 Live2D' : '还原默认原创立绘'}
                  className="flex h-7 w-7 items-center justify-center rounded-md border border-border-default bg-bg-app text-text-secondary hover:bg-bg-subtle"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                </button>
              ) : null}
            </>
          )}

          {scope && (
            <button
              type="button"
              aria-label={minimized ? '展开对话' : '收起对话'}
              title={minimized ? '展开对话' : '收起对话，保留授权'}
              onClick={() => {
                setMinimized((v) => !v)
                setOffset({ x: 0, y: 0 })
              }}
              className="flex size-7 items-center justify-center rounded-md text-sm hover:bg-bg-subtle"
            >
              {minimized ? '＋' : '−'}
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭管家对话框"
            className="flex h-7 w-7 items-center justify-center rounded-md text-text-muted hover:bg-bg-subtle hover:text-text-primary"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {scope && !restricted && (
        <nav
          aria-label="助手模式"
          className="mx-3 mt-2 grid shrink-0 grid-cols-2 gap-1 rounded-xl bg-bg-subtle p-1 text-xs"
        >
          {(
            [
              ['ai', '智能助手'],
              ['dot', 'Dot'],
            ] as const
          ).map(([key, title]) => (
            <button
              key={key}
              type="button"
              aria-pressed={mode === key}
              disabled={sending || !!executingId || toolBusy || models.review || !!reviewEdit || !!binding}
              onClick={() => {
                setTool(undefined)
                setMode(key)
                setSettings(false)
                setPreviewQuestion(undefined)
                setTab('chat')
              }}
              className="flex min-h-8 items-center justify-center gap-1 rounded-lg font-medium text-text-secondary transition hover:text-text-primary aria-pressed:bg-bg-surface aria-pressed:text-accent aria-pressed:shadow-sm"
            >
              {title}
              {key === 'dot' && !!scope.tick?.due && (
                <span role="status" className="rounded-full bg-accent px-1.5 text-[11px] text-accent-foreground">
                  {scope.tick.due}
                </span>
              )}
            </button>
          ))}
        </nav>
      )}

      {notice && (
        <p role="status" className="shrink-0 border-t border-border-default px-3 py-1.5 text-xs text-text-secondary">
          {notice}
        </p>
      )}
      <div
        data-chat-body=""
        inert={models.review}
        className={'flex min-h-0 flex-1 flex-col ' + (models.review ? 'opacity-20' : '')}
      >
        {models.loading ? (
          <div role="status" className="p-4 text-xs text-text-secondary">
            正在恢复本次对话…
          </div>
        ) : scope && (mode === 'dot' || tool) ? (
          <Suspense fallback={<p className="p-4 text-sm">正在打开助手…</p>}>
            <AgentPanel
              key={thread + (tool ?? mode)}
              route={route}
              onLock={setToolBusy}
              mode={tool ?? 'dot'}
              {...scope}
              onTick={scope.publish}
              onClose={tool ? () => setTool(undefined) : onClose}
            />
          </Suspense>
        ) : shot && scope && route.target ? (
          <CanvasReview
            shot={shot}
            model={route.target.model}
            send={(text) => void sendUtterance(text, undefined, undefined, undefined, undefined, undefined, shot)}
            cancel={() => setShot(undefined)}
            refresh={(text) => setShot(takeCanvasShot(scope, text, route.session))}
          />
        ) : canUseModel && previewQuestion ? (
          <ExternalReview
            target={route.target}
            question={previewQuestion}
            onCancel={() => {
              setPreviewQuestion(undefined)
              requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }))
            }}
            onConfirm={(question, target) => void sendUtterance(input, undefined, question, target)}
          />
        ) : canUseModel && settings ? (
          <ModelSettings account={userId} key={storageScope} onBack={() => setSettings(false)} />
        ) : (
          <>
            {/* 标签栏 */}
            <div className="flex items-center justify-between border-b border-border-default bg-bg-subtle/50 px-3 py-1.5 text-xs">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setTab('chat')}
                  className={`flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition-colors ${
                    tab === 'chat'
                      ? 'bg-accent text-accent-foreground'
                      : 'text-text-secondary hover:bg-bg-subtle hover:text-text-primary'
                  }`}
                >
                  <MessageSquare className="h-3 w-3" />
                  <span>{scope ? '对话' : '自然语言控制'}</span>
                </button>
                {!restricted && (
                  <button
                    type="button"
                    disabled={!!reviewEdit || !!binding || sending}
                    onClick={() => setTab('habits')}
                    className={`flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition-colors ${
                      tab === 'habits'
                        ? 'bg-accent text-accent-foreground'
                        : 'text-text-secondary hover:bg-bg-subtle hover:text-text-primary'
                    }`}
                  >
                    <Lightbulb className="h-3 w-3" />
                    <span>习惯建议</span>
                  </button>
                )}
              </div>

              {tab === 'chat' ? (
                <div className="flex items-center gap-1.5">
                  {messages.length > 0 ? (
                    <button
                      type="button"
                      onClick={() => {
                        setMessages([])
                        remember(undefined)
                        pendingOffer.current = undefined
                        const next = randomId()
                        setConversation({ thread, id: next })
                        try {
                          sessionStorage.setItem(conversationKey(thread), next)
                        } catch {
                          /* ignore */
                        }
                      }}
                      disabled={sending || !!executingId || !!reviewEdit || !!binding}
                      title="清空对话与本页记录"
                      className="text-text-muted hover:text-text-primary"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  ) : null}
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => void loadHabits()}
                  className="text-[11px] text-accent hover:underline"
                >
                  刷新
                </button>
              )}
            </div>

            {/* 主体内容 */}
            {tab === 'chat' ? (
              <>
                <div
                  ref={attachLog}
                  role="log"
                  aria-label="智能助手对话记录"
                  className="flex-1 space-y-3 overflow-y-auto p-3 text-xs"
                >
                  {messages.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-border-default bg-bg-app/60 p-3 text-text-secondary">
                      <div className="mb-1.5 flex items-center gap-1.5 font-medium text-text-primary">
                        <Bot className="h-3.5 w-3.5 text-accent" />
                        <span>可以这样开始</span>
                      </div>
                      <p className="mb-2.5 text-[11px] leading-relaxed text-text-muted">
                        {route.canvas
                          ? '可以直接聊天、编辑户型或控制设备。普通编辑立即保存，可说「撤回上一步」。删除和设备控制会先请你确认。'
                          : route.direct
                            ? '可以直接聊天或控制已授权的设备。操作前会请你确认。'
                            : canUseModel && scope?.user.role === 'admin'
                              ? '本地处理设备指令和图纸导入，开启全程 AI 后还可以通过对话修改户型。'
                              : '可以控制你有权使用的设备，执行前会先请你确认。'}
                      </p>
                      <div className="flex flex-wrap gap-1.5">
                        {(route.canvas
                          ? scope?.canDraw
                            ? ['画一个5米乘4米的客厅，茶几上放台灯', '帮我设计一个安静的阅读角']
                            : ['看一下当前户型', '打开客厅主灯', '把选中的家具向右移动 30 厘米']
                          : route.direct
                            ? ['帮我设计一个安静的阅读角', '怎样让卧室更适合睡眠？']
                            : ['把书房台灯亮度调到 70%', '客厅电视音量调到 32%', '把客厅空调调到 26 度', '打开客厅主灯']
                        ).map((sample) => (
                          <button
                            key={sample}
                            type="button"
                            onClick={() => {
                              setInput(sample)
                              inputRef.current?.focus()
                            }}
                            className="rounded-full border border-border-default bg-bg-surface px-2.5 py-1 text-[11px] text-text-primary transition-colors hover:border-accent hover:text-accent"
                          >
                            {sample}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  {transcript.more}
                  {transcript.rows.map((msg) => {
                    const pr = msg.parseResult
                    const blocked =
                      pr?.status === 'confirm' && !msg.executed && !msg.cancelled
                        ? blockedReason(pr, msg.preview, states ?? {}, connected, Date.now() - msg.createdAt)
                        : ''
                    const isExternal = !!msg.source && msg.source !== 'keyword-fallback'
                    const provider = isExternal ? providerLabels[msg.source as ModelProvider] : '本地解析'
                    const isExecFailure =
                      msg.execStatus === 'rejected' || msg.execStatus === 'partial' || msg.execStatus === 'error'
                    return (
                      <div
                        key={msg.id}
                        className={`flex flex-col ${msg.role === 'user' ? 'items-end' : 'items-start'}`}
                      >
                        <div
                          className={`max-w-[94%] rounded-xl px-3 py-2.5 ${
                            msg.role === 'user'
                              ? 'bg-accent text-accent-foreground shadow-xs'
                              : 'border border-border-default bg-bg-app text-text-primary'
                          }`}
                        >
                          {msg.role === 'assistant' ? (
                            <div className="mb-1.5 flex flex-wrap items-center gap-1.5 text-[10px]">
                              <span className="text-text-muted">AI 管家</span>
                              {msg.source ? (
                                isExternal ? (
                                  <span
                                    className="inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 font-medium"
                                    style={{
                                      backgroundColor: 'var(--butler-ext-bg)',
                                      color: 'var(--butler-ext-text)',
                                      borderColor: 'var(--butler-ext-border)',
                                    }}
                                  >
                                    <Sparkles className="h-2.5 w-2.5" />
                                    {provider}
                                    {msg.model && ' · ' + msg.model}
                                  </span>
                                ) : (
                                  <span className="inline-flex items-center gap-1 rounded-full border border-border-default bg-bg-subtle px-1.5 py-0.5 font-medium text-text-secondary">
                                    <Cpu className="h-2.5 w-2.5" />
                                    本地解析
                                  </span>
                                )
                              ) : null}
                            </div>
                          ) : null}

                          {/* 外部模型降级说明：低饱和度中性提示，避免大面积黄色警告 */}
                          {msg.externalApproved && !isExternal && (
                            <div
                              className="mb-2 flex items-start gap-1.5 rounded-lg border px-2 py-1.5 text-[11px] leading-snug"
                              style={{
                                backgroundColor: 'var(--butler-info-bg)',
                                color: 'var(--butler-info-text)',
                                borderColor: 'var(--butler-info-border)',
                              }}
                            >
                              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 opacity-80" />
                              <span>
                                外部模型未返回结果或已降级，本次自动回退为本地解析（授权外发内容可能已送达外部服务）。
                              </span>
                            </div>
                          )}

                          <div className="whitespace-pre-wrap break-words leading-relaxed">{msg.text}</div>

                          {/* 歧义候选点选（FR-8.6） */}
                          {pr?.status === 'clarify' &&
                          !msg.cancelled &&
                          pr.clarifyOptions &&
                          pr.clarifyOptions.length > 0 ? (
                            <div className="mt-2 flex flex-wrap gap-1.5">
                              {pr.clarifyOptions.map((opt) => (
                                <button
                                  key={opt.itemId}
                                  type="button"
                                  disabled={sending}
                                  onClick={() => void sendUtterance(msg.utterance ?? '', opt.itemId)}
                                  className="rounded-md border border-accent/40 bg-accent/10 px-2 py-1 text-[11px] font-medium text-accent transition-colors hover:bg-accent/20"
                                >
                                  {opt.roomName ? `${opt.roomName} · ${opt.itemName}` : opt.itemName}
                                </button>
                              ))}
                            </div>
                          ) : null}

                          {/* 无法解析时的示例提示 */}
                          {pr?.status === 'unparseable' && pr.examples && pr.examples.length > 0 ? (
                            <div className="mt-2 flex flex-wrap gap-1">
                              {pr.examples.map((ex) => (
                                <button
                                  key={ex}
                                  type="button"
                                  onClick={() => void sendUtterance(ex)}
                                  className="rounded-full border border-border-default bg-bg-surface px-2 py-0.5 text-[10px] text-text-secondary hover:border-accent hover:text-accent"
                                >
                                  {ex}
                                </button>
                              ))}
                            </div>
                          ) : null}

                          {/* 第二阶段 · 操作确认卡片 + 第三阶段 · 执行反馈 */}
                          {pr?.status === 'confirm' ? (
                            <div className="mt-2.5 space-y-2 rounded-lg border border-border-default bg-bg-surface p-2.5">
                              {pr.highRisk ? (
                                <div
                                  className="flex items-start gap-1.5 rounded-md border px-2 py-1.5 text-[11px] leading-snug"
                                  style={{
                                    backgroundColor: 'var(--butler-warn-bg)',
                                    color: 'var(--butler-warn-text)',
                                    borderColor: 'var(--butler-warn-border)',
                                  }}
                                >
                                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                  <span>{pr.highRiskReason || '该操作属于高危操作，请核对影响范围后二次确认。'}</span>
                                </div>
                              ) : null}

                              {(pr.actions?.length ?? 0) > 0 ? (
                                <ul className="divide-y divide-border-default/60">
                                  {pr.actions.map((a, idx) => (
                                    <li
                                      key={`${a.itemId}-${a.capabilityKey}-${idx}`}
                                      className="flex flex-col gap-1 py-1.5 first:pt-0 last:pb-0 text-[11px]"
                                    >
                                      <div className="flex items-center justify-between gap-2">
                                        <span className="break-words font-semibold text-text-primary">
                                          {a.roomName ? `${a.roomName} · ` : ''}
                                          {a.itemName}
                                        </span>
                                        <span className="shrink-0 text-[10px] text-text-muted">{provider}</span>
                                      </div>
                                      <div className="flex items-center justify-between gap-2 text-[11px]">
                                        <span className="text-text-secondary">{a.capabilityName}</span>
                                        <span className="rounded bg-bg-subtle px-1.5 py-0.5 font-medium text-text-primary">
                                          {previousReading(msg.preview?.[idx]?.previous, a.unit)} → {a.displayValue}
                                        </span>
                                      </div>
                                    </li>
                                  ))}
                                </ul>
                              ) : null}

                              {/* 第三阶段 · 真实执行反馈（仅设备返回成功后显示绿色成功） */}
                              {msg.executed ? (
                                <div
                                  role="status"
                                  className="flex items-start gap-1.5 rounded-md border px-2 py-1.5 text-[11px] font-medium leading-snug"
                                  style={{
                                    backgroundColor: 'var(--butler-success-bg)',
                                    color: 'var(--butler-success-text)',
                                    borderColor: 'var(--butler-success-border)',
                                  }}
                                >
                                  <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                  <span className="whitespace-pre-wrap break-words">
                                    {msg.outcome || '设备已执行成功'}
                                  </span>
                                </div>
                              ) : isExecFailure ? (
                                <div
                                  role="alert"
                                  className="flex items-start gap-1.5 rounded-md border px-2 py-1.5 text-[11px] leading-snug"
                                  style={{
                                    backgroundColor: 'var(--butler-danger-bg)',
                                    color: 'var(--butler-danger-text)',
                                    borderColor: 'var(--butler-danger-border)',
                                  }}
                                >
                                  <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                  <span className="whitespace-pre-wrap break-words">
                                    {msg.outcome || '指令执行失败，请检查设备状态后重试'}
                                  </span>
                                </div>
                              ) : msg.cancelled ? (
                                <div role="status" className="text-[11px] text-text-muted">
                                  {msg.outcome || '已取消本次操作'}
                                </div>
                              ) : blocked ? (
                                <div
                                  role="status"
                                  className="flex items-start gap-1.5 rounded-md border px-2 py-1.5 text-[11px] leading-snug"
                                  style={{
                                    backgroundColor: 'var(--butler-info-bg)',
                                    color: 'var(--butler-info-text)',
                                    borderColor: 'var(--butler-info-border)',
                                  }}
                                >
                                  <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 opacity-80" />
                                  <span>{blocked}</span>
                                </div>
                              ) : (
                                <div className="space-y-2 border-t border-border-default/60 pt-2">
                                  <p className="text-[11px] text-text-muted">
                                    5 分钟内单次有效。如需调整，请重新输入。
                                  </p>
                                  {pr.highRisk && (
                                    <label className="flex cursor-pointer items-start gap-1.5 text-xs text-text-primary">
                                      <input
                                        type="checkbox"
                                        className="mt-0.5 shrink-0 accent-accent"
                                        checked={reviewedId === msg.id}
                                        onChange={(e) => setReviewedId(e.target.checked ? msg.id : undefined)}
                                      />
                                      <span>我已核对影响范围和当前安全条件</span>
                                    </label>
                                  )}
                                  <DecisionActions
                                    busy={!!executingId || sending}
                                    disabled={pr.highRisk && reviewedId !== msg.id}
                                    danger={pr.highRisk}
                                    confirm={
                                      executingId === msg.id
                                        ? '正在执行…'
                                        : pr.highRisk
                                          ? '高危二次确认执行'
                                          : '确认执行'
                                    }
                                    onReject={() => handleCancelAction(msg.id)}
                                    onConfirm={() => void handleConfirmExecute(msg)}
                                    onRevise={(note) => {
                                      handleCancelAction(msg.id)
                                      if (!route.direct) {
                                        setInput(note)
                                        return
                                      }
                                      void sendUtterance(
                                        '调整上次未执行的控制方案，原指令：' +
                                          (msg.utterance ?? '').slice(0, 3000) +
                                          '。修改要求：' +
                                          note,
                                      )
                                    }}
                                  />
                                </div>
                              )}
                            </div>
                          ) : null}
                        </div>
                      </div>
                    )
                  })}

                  {/* 第一阶段 · 解析中加载态 */}
                  {sending ? (
                    <div className="flex items-start">
                      <div className="inline-flex items-center gap-2 rounded-xl border border-border-default bg-bg-app px-3 py-2 text-xs text-text-secondary">
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />
                        <span>
                          {sendingMode === 'external'
                            ? '正在等待模型回复…'
                            : sendingMode === 'executing'
                              ? '正在执行已确认的操作…'
                              : sendingMode === 'saving'
                                ? '正在校验并更新画布…'
                                : '正在本地解析指令…'}
                        </span>
                      </div>
                    </div>
                  ) : null}
                </div>

                {binding && (
                  <BindingCard
                    request={binding.request}
                    choices={binding.imported}
                    select={(request) => {
                      if (!bindingActive.current) setBinding({ ...binding, request })
                    }}
                    available={scope?.user.mijiaAvailable}
                    waiting={binding.opening}
                    open={openBinding}
                    cancel={() => {
                      if (bindingActive.current) return
                      setBinding(undefined)
                      append(binding.imported ? '已跳过待扫码的设备，其他导入结果保持不变。' : bindingSummary())
                    }}
                  />
                )}
                {reviewEdit && (
                  <section
                    aria-label="操作确认"
                    className="mx-2 mb-2 max-h-[50%] shrink-0 space-y-2 overflow-auto rounded-xl border border-amber-500/50 bg-bg-app p-3 text-xs text-text-primary"
                  >
                    <strong className="flex items-center gap-1.5">
                      <AlertTriangle size={15} />
                      {reviewEdit.kind === 'delete' ? '确认删除这些内容？' : '确认控制设备？'}
                    </strong>
                    <p className="whitespace-pre-wrap break-words leading-relaxed">{reviewEdit.details}</p>
                    {reviewEdit.kind === 'delete' && (
                      <p className="text-text-secondary">布局可在本页撤回。设备绑定、历史和个人记录可能无法恢复。</p>
                    )}
                    <DecisionActions
                      danger
                      busy={sending}
                      confirm={reviewEdit.kind === 'delete' ? '确认删除' : '确认控制'}
                      onReject={() => void resolveEdit(false)}
                      onConfirm={() => void resolveEdit(true)}
                      onRevise={(note) => {
                        const feedback =
                          '原方案未执行。原请求：' +
                          reviewEdit.prompt.slice(0, 2600) +
                          '。原方案：' +
                          reviewEdit.details.slice(0, 780) +
                          '。请只按以下新要求调整：' +
                          note
                        setReviewEdit(undefined)
                        void sendUtterance(feedback, undefined, undefined, undefined, undefined, note)
                      }}
                    />
                  </section>
                )}
                {note && (
                  <section
                    aria-label="私人记忆确认"
                    className="mx-2 mb-2 max-h-[50%] shrink-0 space-y-2 overflow-auto rounded-xl border border-border-default bg-bg-app p-3 text-xs"
                  >
                    <strong>在本家庭保存这条私人记录？</strong>
                    <p className="whitespace-pre-wrap break-words">{note.text}</p>
                    <p>仅你的智能助手和 Dot 可查，不会发送给外部模型。</p>
                    <DecisionActions
                      busy={sending}
                      confirm="确认保存"
                      onReject={() => void resolveNote(false)}
                      onConfirm={() => void resolveNote(true)}
                    />
                  </section>
                )}
                {scope?.user.role === 'admin' && !reviewEdit && !binding && !note && (
                  <div className="shrink-0 border-t border-border-default px-2 pt-1">
                    <EditorToolbar
                      key={[route.session, route.target?.provider, route.target?.model, route.target?.personal].join(
                        '/',
                      )}
                      scope={scope}
                      route={route}
                      focus={focus}
                      input={input}
                      disabled={sending || !!executingId || !!pending || models.review}
                      open={setTool}
                      reviewCanvas={() => setShot(takeCanvasShot(scope, input, route.session))}
                      send={(text, files) => void sendUtterance(text, undefined, undefined, undefined, files)}
                    />
                  </div>
                )}
                {/* 输入框 */}
                <form
                  hidden={!!reviewEdit || !!binding || !!note}
                  onSubmit={(e) => {
                    e.preventDefault()
                    void sendUtterance(input)
                  }}
                  className="shrink-0 space-y-1.5 border-t border-border-default bg-bg-surface p-2.5"
                >
                  <div className="flex items-center justify-between gap-1 text-[11px] text-text-secondary">
                    {scope && !restricted && (
                      <SkillPicker
                        mode="agent"
                        client={scope.client}
                        disabled={sending || !!executingId || !!pending || models.review}
                        direct={route.direct}
                        onChoose={setInput}
                        check={() => void sendUtterance('离家检查')}
                      />
                    )}
                    <span className="truncate">
                      {route.direct
                        ? route.canvas
                          ? '可编辑画布 · 删除与控制需确认'
                          : '全程 AI · 控制需确认'
                        : '本地模式 · 不外发'}
                    </span>
                    {canUseModel && route.target && !route.direct && (
                      <button
                        type="button"
                        className="shrink-0 rounded-md border border-border-default bg-bg-app px-2 py-0.5 text-[11px] font-medium text-accent transition-colors hover:bg-bg-subtle disabled:cursor-not-allowed disabled:text-text-muted"
                        disabled={sending || !!executingId || !input.trim()}
                        onClick={() => setPreviewQuestion(input.trim())}
                      >
                        外发预览
                      </button>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <textarea
                      ref={inputRef}
                      rows={1}
                      title="Enter 发送，Shift + Enter 换行"
                      onKeyDown={(event) => {
                        if (
                          event.key !== 'Enter' ||
                          event.shiftKey ||
                          event.nativeEvent.isComposing ||
                          event.keyCode === 229
                        )
                          return
                        event.preventDefault()
                        if (!sending && !executingId && input.trim()) event.currentTarget.form?.requestSubmit()
                      }}
                      value={input}
                      onChange={(e) => setInput(e.target.value)}
                      aria-label="输入管家指令"
                      placeholder={route.direct ? '提问、编辑户型或控制设备…' : '输入设备指令，或选择文件导入…'}
                      maxLength={route.direct ? 4000 : 200}
                      className="max-h-32 min-h-8 min-w-0 flex-1 resize-none rounded-lg border border-border-default bg-bg-app px-2.5 py-1.5 text-xs leading-5 text-text-primary outline-none [field-sizing:content] focus:border-accent"
                    />
                    {sendingMode === 'external' ? (
                      <button
                        type="button"
                        aria-label="停止生成"
                        title="停止等待模型，取消本轮操作"
                        onClick={stopThinking}
                        className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-text-primary text-bg-surface"
                      >
                        <Square className="size-3.5" fill="currentColor" />
                      </button>
                    ) : (
                      <button
                        type="submit"
                        disabled={sending || !!executingId || !input.trim()}
                        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-accent text-accent-foreground transition-opacity hover:opacity-90 disabled:opacity-45"
                        aria-label="发送指令"
                        title={route.direct ? '发送给 ' + route.target?.model : '本地解析'}
                      >
                        {sending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
                      </button>
                    )}
                  </div>
                </form>
              </>
            ) : (
              /* E4 习惯建议标签页 */
              <div className="flex-1 space-y-2.5 overflow-y-auto p-3 text-xs">
                {loadingHabits ? (
                  <div className="flex items-center justify-center gap-2 py-8 text-text-muted">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>正在分析真实操作记录…</span>
                  </div>
                ) : !habitReport ? null : habitReport.insufficientData ? (
                  <div className="rounded-lg border border-border-default bg-bg-app p-3">
                    <div className="mb-1 font-medium text-text-primary">数据不足</div>
                    <p className="mb-2 text-[11px] text-text-secondary">{habitReport.message}</p>
                    <div className="h-2 overflow-hidden rounded-full bg-bg-subtle">
                      <div
                        className="h-full bg-accent transition-all"
                        style={{
                          width: `${Math.min(100, (habitReport.totalOkLogs / Math.max(1, habitReport.minRequired)) * 100)}%`,
                        }}
                      />
                    </div>
                    <div className="mt-1 text-right text-[10px] text-text-muted">
                      {habitReport.totalOkLogs} / {habitReport.minRequired} 条成功操作
                    </div>
                  </div>
                ) : habitReport.suggestions.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-border-default bg-bg-app p-4 text-center text-text-muted">
                    {habitReport.message}
                  </div>
                ) : (
                  habitReport.suggestions.map((s) => (
                    <div key={s.key} className="rounded-lg border border-border-default bg-bg-app p-2.5">
                      <div className="mb-1 flex items-center justify-between gap-2">
                        <span className="font-medium text-text-primary">{s.title}</span>
                        <span className="rounded bg-accent/10 px-1.5 py-0.5 text-[10px] text-accent">
                          {s.timeSlot} · {s.count} 次
                        </span>
                      </div>
                      <p className="mb-2 text-[11px] leading-relaxed text-text-secondary">{s.explanation}</p>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={!onInspect}
                          onClick={() => {
                            onInspect?.(s.itemId)
                            onClose()
                          }}
                          className="flex-1 rounded-md bg-accent px-2 py-1 text-[11px] font-medium text-accent-foreground hover:opacity-90"
                        >
                          查看设备并核对
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDismissHabit(s.key)}
                          className="rounded-md border border-border-default px-2 py-1 text-[11px] text-text-secondary hover:bg-bg-subtle"
                        >
                          不再提醒
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}
          </>
        )}
      </div>
      {canUseModel && !settings && !tool && !reviewEdit && !binding && tab === 'chat' && (
        <ChatModels
          canShareCanvas={scope?.user.role === 'admin'}
          models={models}
          disabled={sending || !!executingId || toolBusy || !!previewQuestion || !!pending || !!reviewEdit || !!shot}
          openKeys={() => (scope ? scope.openModel() : setSettings(true))}
        />
      )}
    </PopoverContent>
  )
}
