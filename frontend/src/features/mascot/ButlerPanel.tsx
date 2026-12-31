import { editorContext } from '../agent/editorContext.ts'
import { randomId } from '../../lib/randomId.ts'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useAssistantScope } from '../agent/AgentProvider.tsx'
import { lazy, Suspense } from 'react'
import {
  AlertTriangle,
  Bot,
  Check,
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
  dismissButlerSuggestion, providerLabels, type ModelProvider, type ButlerModelStatus,
  executeButler,
  listButlerSuggestions,
  parseButler,
  type ButlerHabitReport,
  type ButlerParseResult,
} from '../../api/client.ts'
import { useLiveStore } from '../../store/liveState.ts'
import { blockedReason, parsePermissions, previousReading, reviewActions, transcript, type ReviewedActions } from './approval.ts'
import type { MascotEvent } from './director.ts'
import type { LoadedSakuraPack } from './sakuraImport.ts'

const chatKey = (scope: string) => `smarthome:butler-chat-v3:${scope}`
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
  id: string
  role: 'user' | 'assistant'
  text: string
  createdAt: number
  model?:string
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

function loadMessages(scope: string): ChatMessage[] {
  if (typeof sessionStorage === 'undefined') return []
  try {
    const raw = sessionStorage.getItem(chatKey(scope))
    if (!raw) return []
    const parsed = JSON.parse(raw) as ChatMessage[]
    return Array.isArray(parsed) ? transcript(parsed) : []
  } catch {
    return []
  }
}

const AgentPanel = lazy(() => import('../agent/AgentPanel.tsx'))
type AssistantMode = 'ai' | 'agent' | 'dot'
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
  const [messages, setMessages] = useState<ChatMessage[]>(() => loadMessages(storageScope))
  const [conversationId, setConversationId] = useState(() => getConversationId(storageScope))
  const canUseModel = !!userId?.trim() && !restricted
  const models = useChatModels(open && canUseModel ? userId : undefined)
  const { route } = models
  const dock = scope?.dock
  const agentOpen = open && mode === 'agent'
  useEffect(()=>{
    if (!dock || !agentOpen) return
    dock(true)
    return () => dock(false)
  }, [agentOpen, dock])
  const [toolBusy,setToolBusy] = useState(false)
  const history = useRef<{session:number;turns:Array<{user:string;assistant:string}>}>({session:0,turns:[]})
  const [previewQuestion, setPreviewQuestion] = useState<string>()
  const inFlight = useRef(false)
  const [input, setInput] = useState('')
  const [sending, setSending] = useState(false)
  const [sendingMode, setSendingMode] = useState<'local' | 'external' | null>(null)
  const [executingId, setExecutingId] = useState<string | null>(null)
  const [reviewedId, setReviewedId] = useState<string>()
  const connected = useLiveStore((s) => s.connected)
  const states = useLiveStore((s) => open ? s.states : undefined)
  const pending = messages.find((m) => m.preview && !m.executed && !m.cancelled)
  useEffect(() => {
    if (!pending) return
    const discard = (outcome: string) => setMessages((prev) => prev.map((m) => m.id === pending.id
      ? { ...m, cancelled: true, outcome } : m))
    if (executingId) return
    if (!open || !connected || mode!=='ai') {
      discard('计划已失效，请重新输入。')
      return
    }
    const timer = window.setTimeout(() => discard('确认已过期，请重新输入。'), Math.max(0, pending.createdAt + 300_000 - Date.now()))
    return () => window.clearTimeout(timer)
  }, [open, connected, pending, executingId,mode])
  const [habitReport, setHabitReport] = useState<ButlerHabitReport | null>(null)
  const [loadingHabits, setLoadingHabits] = useState(false)

  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const [importing, setImporting] = useState(false)
  const folderInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    try {
      sessionStorage.setItem(chatKey(storageScope), JSON.stringify(transcript(messages)))
    } catch {
      // ignore quota errors
    }
  }, [messages, storageScope])

  useEffect(() => {
    if (open && listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight
    }
  }, [messages, open, tab, sending])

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

  const sendUtterance = async (rawText: string, clarifyItemId?: string, approvedQuestion?: string, target?:ButlerModelStatus) => {
    const text = rawText.trim()
    if (!text || inFlight.current || sending || executingId) return
    if (models.review) return
    const direct = route.direct && canUseModel
    if (direct && (!route.target?.configured || clarifyItemId || approvedQuestion)) {
      toast.error('请在全程 AI 中重新输入问题。')
      return
    }
    const destination = direct ? route.target : target
    const permissions = direct ? {allowExternalLLM:true,forceFallback:false} : parsePermissions(canUseModel, text, approvedQuestion, clarifyItemId)
    const turns=history.current.session===route.session?history.current.turns:[]
    if (approvedQuestion !== undefined && !permissions.allowExternalLLM) {
      setPreviewQuestion(undefined)
      toast.error('内容或权限已变化，请重新核对后发送。')
      return
    }
    inFlight.current = true
    setPreviewQuestion(undefined)
    setReviewedId(undefined)
    setMessages((prev) => prev.map((m) => m.parseResult && !m.cancelled && !m.executed
      ? { ...m, cancelled: true, outcome: '已由新指令替代。' } : m))
    setSending(true)
    setSendingMode(permissions.allowExternalLLM ? 'external' : 'local')
    if (!clarifyItemId) {
      setInput('')
      setMessages((prev) => [
        ...prev,
        { id: `u-${Date.now()}`, role: 'user', text, createdAt: Date.now() },
      ])
    }
    onMascotEvent({ type: 'BUTLER_THINKING' })

    try {
      const res = await parseButler({
        utterance: text,
        conversationId,
        ...permissions,
        expectedProvider: destination?.provider,
        expectedModel: destination?.model,
        expectedPersonal: destination?.personal,
        ...(direct ? {
          direct: true,
          shareDevices: route.devices,
          history: turns,
          canvas: route.canvas && scope?.user.role === 'admin' ? editorContext(scope, true) : undefined,
        } : {}),
        clarifyItemId,
      }, userId)
      if (direct) {
        history.current={session:route.session,turns:[...turns,{user:text,assistant:res.reply.slice(0,4000)}].slice(-4)}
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
      const msg = e instanceof Error ? e.message : '解析请求失败'
      setMessages((prev) => [
        ...prev,
        {
          id: `e-${Date.now()}`,
          role: 'assistant',
          text: msg,
          createdAt: Date.now(),
          externalApproved: !direct && permissions.allowExternalLLM,
          execStatus: 'error',
        },
      ])
      onMascotEvent({ type: 'COMMAND_REJECTED', reason: msg })
    } finally {
      inFlight.current = false
      setSending(false)
      setSendingMode(null)
    }
  }

  const handleConfirmExecute = async (msg: ChatMessage) => {
    const res = msg.parseResult
    if (!res || msg.cancelled || msg.executed || executingId || sending || (res.highRisk && reviewedId !== msg.id)) return
    const live = useLiveStore.getState()
    const problem = blockedReason(res, msg.preview, live.states, live.connected, Date.now() - msg.createdAt)
    if (problem) {
      toast.error(problem)
      return
    }
    const finish = (outcome: string, execStatus: 'ok' | 'partial' | 'rejected' | 'error') => setMessages((prev) => prev.map((m) =>
      m.id === msg.id ? { ...m, executed: execStatus === 'ok', cancelled: execStatus !== 'ok', execStatus, outcome } : m))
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
      const failures = (exec.results ?? []).filter((r) => r.status !== 'ok').map((r) => r.error).filter(Boolean)
      const extra = [...new Set(failures)].filter((failure) => failure && !exec.reply.includes(failure))
      const status: 'ok' | 'partial' | 'rejected' = exec.status === 'ok' ? 'ok' : exec.status === 'partial' ? 'partial' : 'rejected'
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
    setMessages((prev) =>
      prev.map((m) => (m.id === msgId ? { ...m, cancelled: true } : m)),
    )
    onMascotEvent({ type: 'BUTLER_REPLY', mood: '中性', bubble: '好的，已取消本次操作。' })
  }

  const handleDismissHabit = async (key: string) => {
    try {
      await dismissButlerSuggestion(key)
      setHabitReport((prev) =>
        prev ? { ...prev, suggestions: prev.suggestions.filter((s) => s.key !== key) } : prev,
      )
      toast.message('已不再提醒该条习惯建议')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '保存偏好失败')
    }
  }

  if (!open) return null

  return (
    <PopoverContent
      aria-label="智能管家对话"
      data-agent-docked={agentOpen ? 'true' : undefined}
      onInteractOutside={e=>{
        if(agentOpen && e.target instanceof Element && e.target.closest('main[data-agent-canvas]')) e.preventDefault()
      }}
      side={layout.side}
      sideOffset={layout.sideOffset}
      collisionPadding={layout.collisionPadding}
      updatePositionStrategy="always"
      onOpenAutoFocus={e => {
        e.preventDefault()
        inputRef.current?.focus({ preventScroll: true })
      }}
      className="pointer-events-auto flex flex-col overflow-hidden rounded-xl border border-border-default bg-bg-surface/95 p-0 shadow-2xl"
      style={{
        backdropFilter: 'blur(var(--glass-blur, 14px))',
        width: mode==='ai'? layout.width : 'min(480px, calc(100vw - 24px), var(--radix-popover-content-available-width))',
        height: mode==='ai'? layout.height : 'min(680px, calc(100dvh - 24px), var(--radix-popover-content-available-height))',
      }}
    >
      {/* 头部 */}
      <div className="flex items-center justify-between gap-2 border-b border-border-default px-3 py-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-accent/15 text-accent">
            <Sparkles className="h-3.5 w-3.5" />
          </div>
          <div className="min-w-0">
            <div className="truncate text-xs font-semibold text-text-primary">
              {live2d ? '智能管家 · ' + (characterName ?? '夜乃樱') : pack?.name ?? '智能管家 · 小樱'}
            </div>
            <p className="truncate text-[11px] text-text-muted">{route.direct?(route.canvas?'全程 AI · 共享编辑户型':'全程 AI · 不降级'):mode==='agent'?'直接编辑 · 可聊天撤回':mode==='dot'?'私人记忆 · 住宅时区':canUseModel ? '默认本地解析' : '仅本地解析'}</p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {canUseModel && !previewQuestion && <button
            type="button"
            onClick={() => scope ? scope.open() : setSettings((v) => !v)}
            disabled={sending || toolBusy || !!executingId || models.review}
            aria-pressed={settings}
            aria-label={scope?'工具权限':'模型密钥'}
            title={scope?'工具权限':'模型密钥'}
            className="flex h-7 items-center gap-1 rounded-md border border-border-default px-2 text-[11px] hover:bg-bg-subtle aria-pressed:text-accent"
          >
            <Settings2 className="h-3.5 w-3.5" />{scope?'工具权限':'密钥'}
          </button>}
          {canUseModel && mode==='ai' && !previewQuestion && <>
          <button
            type="button"
            disabled={importing}
            onClick={() => folderInputRef.current?.click()}
            title="导入 Live2D Cubism 模型文件夹（含 .model3.json）或立绘包" aria-label="导入角色文件夹"
            className="flex h-7 items-center gap-1 rounded-md border border-border-default bg-bg-app px-1.5 text-[11px] text-text-secondary hover:bg-bg-subtle"
          >
            {importing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <FolderUp className="h-3.5 w-3.5" />}
            {importing ? '导入中' : 'Live2D'}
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
              title={live2d ? "清除缓存并恢复默认 Live2D" : "还原默认原创立绘"}
              className="flex h-7 w-7 items-center justify-center rounded-md border border-border-default bg-bg-app text-text-secondary hover:bg-bg-subtle"
            >
              <RotateCcw className="h-3.5 w-3.5" />
            </button>
          ) : null}
          </>}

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

      {scope && !restricted && <nav aria-label="助手模式" className="mx-3 mt-2 grid shrink-0 grid-cols-3 gap-1 rounded-xl bg-bg-subtle p-1 text-xs">
        {([['ai','AI 控制'],['agent','Agent'],['dot','Dot']] as const).map(([key,title])=>
          <button key={key} type="button" aria-pressed={mode===key} disabled={sending||!!executingId||toolBusy||models.review}
            onClick={()=>{setMode(key);setSettings(false);setPreviewQuestion(undefined);setTab('chat')}}
            className="flex min-h-8 items-center justify-center gap-1 rounded-lg font-medium text-text-secondary transition hover:text-text-primary aria-pressed:bg-bg-surface aria-pressed:text-accent aria-pressed:shadow-sm">
            {title}{key==='dot' && !!scope.tick?.due && <span role="status" className="rounded-full bg-accent px-1.5 text-[11px] text-accent-foreground">{scope.tick.due}</span>}
          </button>)}
      </nav>}
      {canUseModel&&!settings&&tab==='chat'&&<ChatModels canShareCanvas={scope?.user.role==='admin'} models={models} disabled={sending||!!executingId||toolBusy||!!previewQuestion||!!pending}
        openKeys={()=>scope?scope.openModel():setSettings(true)} />}
      <div inert={models.review} className={'flex min-h-0 flex-1 flex-col '+(models.review?'opacity-20':'')}>
      {scope && mode!=='ai' ?
        <Suspense fallback={<p className="p-4 text-sm">正在打开助手…</p>}>
          <AgentPanel key={mode} route={route} onLock={setToolBusy} mode={mode} {...scope} onTick={scope.publish} onClose={onClose} />
        </Suspense> : canUseModel && previewQuestion ? (
        <ExternalReview target={route.target} question={previewQuestion} onCancel={() => {
          setPreviewQuestion(undefined)
          requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }))
        }} onConfirm={(question,target) => void sendUtterance(input, undefined, question,target)} />
      ) : canUseModel && settings ? (
        <ModelSettings account={userId} key={storageScope} onBack={() => setSettings(false)} />
      ) : <>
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
            <span>自然语言控制</span>
          </button>
          {!restricted && <button
            type="button"
            onClick={() => setTab('habits')}
            className={`flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition-colors ${
              tab === 'habits'
                ? 'bg-accent text-accent-foreground'
                : 'text-text-secondary hover:bg-bg-subtle hover:text-text-primary'
            }`}
          >
            <Lightbulb className="h-3 w-3" />
            <span>习惯建议</span>
          </button>}
        </div>

        {tab === 'chat' ? (
          <div className="flex items-center gap-1.5">
            {messages.length > 0 ? (
              <button
                type="button"
                onClick={() => {
                  history.current={session:0,turns:[]}
                  setMessages([])
                  const next = randomId()
                  setConversationId(next)
                  try { sessionStorage.setItem(conversationKey(storageScope), next) } catch { /* ignore */ }
                }}
                disabled={sending || !!executingId}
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
          <div ref={listRef} className="flex-1 space-y-3 overflow-y-auto p-3 text-xs">
            {messages.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border-default bg-bg-app/60 p-3 text-text-secondary">
                <div className="mb-1.5 flex items-center gap-1.5 font-medium text-text-primary">
                  <Bot className="h-3.5 w-3.5 text-accent" />
                  <span>试试这样对我说：</span>
                </div>
                <p className="mb-2.5 text-[11px] leading-relaxed text-text-muted">
                  {route.direct&&!route.devices?'可以直接聊任何话题。当前未共享设备，需要控制时请重新开启全程 AI 并勾选设备共享。':'只控制你有权使用的设备，执行前需要确认。门锁和插座仅由管理员在设备详情手动操作。'}
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {(route.direct?['帮我设计一个安静的阅读角','怎样让卧室更适合睡眠？']:['把书房台灯亮度调到 70%', '客厅电视音量调到 32%', '把客厅空调调到 26 度', '打开客厅主灯']).map((sample) => (
                    <button
                      key={sample}
                      type="button"
                      onClick={() => void sendUtterance(sample)}
                      className="rounded-full border border-border-default bg-bg-surface px-2.5 py-1 text-[11px] text-text-primary transition-colors hover:border-accent hover:text-accent"
                    >
                      {sample}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            {messages.map((msg) => {
              const pr = msg.parseResult
              const blocked = pr?.status === 'confirm' && !msg.executed && !msg.cancelled
                ? blockedReason(pr, msg.preview, states ?? {}, connected, Date.now() - msg.createdAt) : ''
              const isExternal = !!msg.source && msg.source!=='keyword-fallback'
              const provider = isExternal ? providerLabels[msg.source as ModelProvider] : '本地解析'
              const isExecFailure = msg.execStatus === 'rejected' || msg.execStatus === 'partial' || msg.execStatus === 'error'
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
                              {provider}{msg.model && " · "+msg.model}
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
                        <span>外部模型未返回结果或已降级，本次自动回退为本地解析（授权外发内容可能已送达外部服务）。</span>
                      </div>
                    )}

                    {/* 普通回复文本（解析失败独立错误态使用清晰红色提示） */}
                    {msg.role === 'assistant' && !pr && msg.execStatus === 'error' ? (
                      <div
                        className="flex items-start gap-1.5 rounded-lg border px-2.5 py-2 text-[11px] leading-relaxed"
                        style={{
                          backgroundColor: 'var(--butler-danger-bg)',
                          color: 'var(--butler-danger-text)',
                          borderColor: 'var(--butler-danger-border)',
                        }}
                      >
                        <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span className="whitespace-pre-wrap break-words">{msg.text}</span>
                      </div>
                    ) : (
                      <div className="whitespace-pre-wrap break-words leading-relaxed">{msg.text}</div>
                    )}

                    {/* 歧义候选点选（FR-8.6） */}
                    {pr?.status === 'clarify' && !msg.cancelled && pr.clarifyOptions && pr.clarifyOptions.length > 0 ? (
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
                                  <span className="shrink-0 text-[10px] text-text-muted">
                                    {provider}
                                  </span>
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
                            <span className="whitespace-pre-wrap break-words">{msg.outcome || '设备已执行成功'}</span>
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
                            <span className="whitespace-pre-wrap break-words">{msg.outcome || '指令执行失败，请检查设备状态后重试'}</span>
                          </div>
                        ) : msg.cancelled ? (
                          <div role="status" className="text-[11px] text-text-muted">{msg.outcome || '已取消本次操作'}</div>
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
                            <p className="text-[11px] text-text-muted">5 分钟内单次有效。如需调整，请重新输入。</p>
                            {pr.highRisk && <label className="flex cursor-pointer items-start gap-1.5 text-xs text-text-primary">
                              <input type="checkbox" className="mt-0.5 shrink-0 accent-accent" checked={reviewedId === msg.id}
                                onChange={(e) => setReviewedId(e.target.checked ? msg.id : undefined)} />
                              <span>我已核对影响范围和当前安全条件</span>
                            </label>}
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                disabled={!!executingId}
                                onClick={() => handleCancelAction(msg.id)}
                                className="min-h-8 rounded-md border border-border-default bg-bg-app px-3 py-1 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-subtle hover:text-text-primary"
                              >
                                取消
                              </button>
                              <button
                                type="button"
                                disabled={!!executingId || sending || (pr.highRisk && reviewedId !== msg.id)}
                                onClick={() => void handleConfirmExecute(msg)}
                                className={`flex min-h-8 flex-1 items-center justify-center gap-1 rounded-md px-3 py-1 text-xs font-medium transition-opacity disabled:cursor-not-allowed disabled:opacity-45 ${
                                  pr.highRisk
                                    ? 'bg-status-danger text-white hover:opacity-90'
                                    : 'bg-accent text-accent-foreground hover:opacity-90'
                                }`}
                              >
                                {executingId === msg.id ? (
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                ) : (
                                  <Check className="h-3.5 w-3.5" />
                                )}
                                <span>{executingId === msg.id ? '正在执行…' : pr.highRisk ? '高危二次确认执行' : '确认执行'}</span>
                              </button>
                            </div>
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
                  <span>{sendingMode === 'external' ? '正在等待模型回复…' : '正在本地解析指令…'}</span>
                </div>
              </div>
            ) : null}
          </div>

          {/* 输入框 */}
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void sendUtterance(input)
            }}
            className="shrink-0 space-y-1.5 border-t border-border-default bg-bg-surface p-2.5"
          >
            <div className="flex items-center justify-between gap-1 text-[11px] text-text-secondary">
              <span className="truncate">{route.direct ? (route.canvas?'全程 AI · 共享编辑户型':route.devices?'全程 AI · 已共享设备名称和房间 · 操作需确认':'全程 AI · 仅对话 · 未共享设备') : '默认由应用服务解析，不发给外部模型'}</span>
              {canUseModel && !route.direct && (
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
              <input
                ref={inputRef}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                aria-label="输入管家指令"
                placeholder={route.direct?'和 '+route.target?.model+' 聊聊…':'例如，把客厅空调调到 26 度'}
                maxLength={route.direct?4000:200}
                className="min-w-0 flex-1 rounded-lg border border-border-default bg-bg-app px-2.5 py-1.5 text-xs text-text-primary outline-none focus:border-accent"
              />
              <button
                type="submit"
                disabled={sending || !!executingId || !input.trim()}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-accent text-accent-foreground transition-opacity hover:opacity-90 disabled:opacity-45"
                aria-label="发送指令"
                title={route.direct?'发送给 '+route.target?.model:'本地解析'}
              >
                {sending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
              </button>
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
                    onClick={() => { onInspect?.(s.itemId); onClose() }}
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
      </>}
      </div>
    </PopoverContent>
  )
}
