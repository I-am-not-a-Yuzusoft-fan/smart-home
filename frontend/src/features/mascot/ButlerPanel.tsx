import { randomId } from '../../lib/randomId.ts'
import { useCallback, useEffect, useRef, useState } from 'react'
import { AgentTrigger } from '../agent/AgentProvider.tsx'
import {
  AlertTriangle,
  Bot,
  Check,
  FolderUp,
  Lightbulb,
  Loader2,
  MessageSquare,
  PlugZap,
  RotateCcw,
  Send,
  Settings2,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react'
import { PopoverContent } from '../../components/ui/popover.tsx'
import type { mascotLayout } from './layout.ts'
import ModelSettings from './ModelSettings.tsx'
import { toast } from 'sonner'
import {
  dismissButlerSuggestion,
  executeButler,
  listButlerSuggestions,
  parseButler,
  probeButler,
  type ButlerHabitReport,
  type ButlerParseResult,
  type ButlerProbeResult,
} from '../../api/client.ts'
import { useLiveStore } from '../../store/liveState.ts'
import { blockedReason, previousReading, reviewActions, transcript, type ReviewedActions } from './approval.ts'
import type { MascotEvent } from './director.ts'
import type { LoadedSakuraPack } from './sakuraImport.ts'

const chatKey = (scope: string) => `smarthome:butler-chat-v3:${scope}`
const conversationKey = (scope: string) => `smarthome:butler-conversation-v3:${scope}`
const externalLLMConsentKey = (scope: string) => `smarthome:butler-external-llm-consent-v3:${scope}`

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

function loadConsent(scope: string): boolean {
  try {
    return sessionStorage.getItem(externalLLMConsentKey(scope)) === 'true'
  } catch {
    return false
  }
}

type ChatMessage = {
  id: string
  role: 'user' | 'assistant'
  text: string
  createdAt: number
  source?: 'deepseek' | 'keyword-fallback'
  parseResult?: ButlerParseResult
  utterance?: string
  preview?: ReviewedActions
  outcome?: string
  executed?: boolean
  cancelled?: boolean
}

type Props = {
  layout: ReturnType<typeof mascotLayout>['panel']
  live2d?: boolean
  modelName?: string
  open: boolean
  userId?: string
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

export default function ButlerPanel({
  layout,
  live2d = false,
  modelName: characterName,
  open,
  userId,
  restricted,
  onInspect,
  onClose,
  onMascotEvent,
  pack,
  onImportFolder,
  onClearPack,
}: Props) {
  const storageScope = userId && userId.trim() ? userId.trim() : 'anon'
  const [settings, setSettings] = useState(false)
  const [tab, setTab] = useState<'chat' | 'habits'>('chat')
  const [messages, setMessages] = useState<ChatMessage[]>(() => loadMessages(storageScope))
  const [conversationId, setConversationId] = useState(() => getConversationId(storageScope))
  const [allowExternalLLM, setAllowExternalLLM] = useState(() => loadConsent(storageScope))
  const prevScopeRef = useRef(storageScope)

  useEffect(() => {
    if (prevScopeRef.current === storageScope) return
    prevScopeRef.current = storageScope
    setSettings(false)
    setProbe(null)
    setMessages(loadMessages(storageScope))
    setConversationId(getConversationId(storageScope))
    setAllowExternalLLM(loadConsent(storageScope))
  }, [storageScope])
  const [input, setInput] = useState('')
  const [sending, setSending] = useState(false)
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
    if (!open || !connected) {
      discard('计划已失效，请重新输入。')
      return
    }
    const timer = window.setTimeout(() => discard('确认已过期，请重新输入。'), Math.max(0, pending.createdAt + 300_000 - Date.now()))
    return () => window.clearTimeout(timer)
  }, [open, connected, pending, executingId])
  const [forceFallback, setForceFallback] = useState(false)
  const localOnly = forceFallback || !allowExternalLLM

  const [probe, setProbe] = useState<ButlerProbeResult | null>(null)
  const [probing, setProbing] = useState(false)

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
  }, [messages, open, tab])

  const runProbe = useCallback(async (silent = false) => {
    setProbing(true)
    try {
      const res = await probeButler()
      setProbe(res)
      if (!silent) {
        if (res.ok) toast.success(res.detail)
        else toast.message(res.detail)
      }
    } catch (e) {
      if (!silent) toast.error(e instanceof Error ? e.message : '连接测试失败')
    } finally {
      setProbing(false)
    }
  }, [])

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
      setTab('chat')
      return
    }
    if (!restricted && tab === 'habits') void loadHabits()
  }, [open, tab, restricted, loadHabits])

  useEffect(() => {
    if (open && !localOnly && !probe) void runProbe(true)
  }, [open, localOnly, probe, runProbe])

  const modelName = probe?.model === 'deepseek-flash' ? 'DeepSeek V4.1 Flash' : probe?.model
  const modelStatus = localOnly
    ? '仅本地解析'
    : probing
      ? '正在检测模型…'
      : probe?.ok
        ? `${modelName} · ${probe.milliseconds}ms`
        : probe?.configured === false
          ? '未配置密钥 · 本地解析'
          : '本地解析 · 请测速检查连接'

  const sendUtterance = async (rawText: string, clarifyItemId?: string) => {
    const text = rawText.trim()
    if (!text || sending || executingId) return
    setReviewedId(undefined)
    setMessages((prev) => prev.map((m) => m.parseResult && !m.cancelled && !m.executed
      ? { ...m, cancelled: true, outcome: '已由新指令替代。' } : m))
    setSending(true)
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
        allowExternalLLM: !localOnly,
        forceFallback: localOnly,
        clarifyItemId,
      })
      setMessages((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: 'assistant',
          text: res.reply,
          createdAt: Date.now(),
          source: res.source,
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
          source: 'keyword-fallback',
        },
      ])
      onMascotEvent({ type: 'COMMAND_REJECTED', reason: msg })
    } finally {
      setSending(false)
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
    const finish = (outcome: string, executed: boolean) => setMessages((prev) => prev.map((m) =>
      m.id === msg.id ? { ...m, executed, cancelled: !executed, outcome } : m))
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
      finish([exec.reply, ...extra].join(' · '), exec.status === 'ok')
      if (exec.status === 'ok') {
        toast.success(exec.reply)
        onMascotEvent({ type: 'COMMAND_OK', summary: exec.reply })
      } else {
        toast.warning(exec.reply)
        onMascotEvent({ type: 'COMMAND_REJECTED', reason: exec.reply })
      }
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : '执行失败'
      finish(errMsg + '。请核对设备状态，原计划不会重发。', false)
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
        width: layout.width,
        height: layout.height,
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
            <div className="flex items-center gap-1.5 text-[10px] text-text-muted">
              <span
                className={`inline-block h-1.5 w-1.5 rounded-full ${
                  localOnly
                    ? 'bg-amber-500'
                    : probe?.ok
                      ? 'bg-emerald-500'
                      : 'bg-slate-400'
                }`}
              />
              <span className="truncate" title={localOnly ? modelStatus : probe?.detail ?? modelStatus}>
                {modelStatus}
              </span>
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => setSettings((v) => !v)}
            aria-pressed={settings}
            title="模型设置"
            className="flex h-7 items-center gap-1 rounded-md border border-border-default px-2 text-[11px] hover:bg-bg-subtle aria-pressed:text-accent"
          >
            <Settings2 className="h-3.5 w-3.5" />模型
          </button>
          <button
            type="button"
            onClick={() => void runProbe(false)}
            disabled={probing || localOnly}
            title={localOnly ? '勾选外发授权后才能连接外部模型' : '测试外部模型连通性'}
            className="flex h-7 items-center gap-1 rounded-md border border-border-default bg-bg-app px-2 text-[11px] text-text-secondary hover:bg-bg-subtle"
          >
            {probing ? <Loader2 className="h-3 w-3 animate-spin" /> : <PlugZap className="h-3 w-3" />}
            <span>测速</span>
          </button>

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

      {!settings && <AgentTrigger onSwitch={onClose} />}
      {settings ? (
        <ModelSettings key={storageScope} onBack={() => setSettings(false)} onChange={() => setProbe(null)} />
      ) : <>
      {/* 标签栏 + 解析模式切换 */}
      <div className="flex items-center justify-between border-b border-border-default bg-bg-subtle/50 px-3 py-1.5 text-xs">
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setTab('chat')}
            className={`flex items-center gap-1 rounded-md px-2 py-1 font-medium transition-colors ${
              tab === 'chat'
                ? 'bg-accent text-white'
                : 'text-text-secondary hover:bg-bg-subtle'
            }`}
          >
            <MessageSquare className="h-3 w-3" />
            <span>自然语言控制</span>
          </button>
          {!restricted && <button
            type="button"
            onClick={() => setTab('habits')}
            className={`flex items-center gap-1 rounded-md px-2 py-1 font-medium transition-colors ${
              tab === 'habits'
                ? 'bg-accent text-white'
                : 'text-text-secondary hover:bg-bg-subtle'
            }`}
          >
            <Lightbulb className="h-3 w-3" />
            <span>习惯建议</span>
          </button>}
        </div>

        {tab === 'chat' ? (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setForceFallback((v) => !v)}
              disabled={!allowExternalLLM}
              className="rounded border border-border-default bg-bg-app px-1.5 py-0.5 text-[10px] text-text-secondary hover:bg-bg-subtle"
              title={allowExternalLLM ? '切换外部 LLM 自动解析或本地关键词解析' : '先授权外部 LLM 后可切换解析模式'}
            >
              {localOnly ? '仅本地' : '自动 LLM'}
            </button>
            {messages.length > 0 ? (
              <button
                type="button"
                onClick={() => {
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

      {tab === 'chat' ? (
        <div className="border-b border-border-default bg-bg-app/70 px-3 py-2 text-[10px] leading-relaxed text-text-secondary">
          <label className="flex cursor-pointer items-start gap-2">
            <input
              type="checkbox"
              className="mt-0.5 shrink-0 accent-accent"
              checked={allowExternalLLM}
              disabled={sending || !!executingId}
              onChange={(event) => {
                const allowed = event.target.checked
                setAllowExternalLLM(allowed)
                try {
                  if (allowed) sessionStorage.setItem(externalLLMConsentKey(storageScope), 'true')
                  else sessionStorage.removeItem(externalLLMConsentKey(storageScope))
                } catch {
                  // Consent applies to this tab even when session storage is unavailable.
                }
              }}
            />
            <span>
              允许向外部模型发送本句及获准设备的必要别名、房间和类型。系统不附加设备编号、历史、图片或实时值。请勿输入隐私信息。取消勾选后仅本地解析。
            </span>
          </label>
        </div>
      ) : null}

      {/* 主体内容 */}
      {tab === 'chat' ? (
        <>
          <div ref={listRef} className="flex-1 space-y-2.5 overflow-y-auto p-3 text-xs">
            {messages.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border-default bg-bg-app/60 p-3 text-text-secondary">
                <div className="mb-1.5 flex items-center gap-1.5 font-medium text-text-primary">
                  <Bot className="h-3.5 w-3.5 text-accent" />
                  <span>试试这样对我说：</span>
                </div>
                <p className="mb-2 text-[11px] text-text-muted">
                  只控制你有权使用的设备，执行前需要确认。门锁和插座仅由管理员在设备详情手动操作。
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {['把书房台灯亮度调到 70%', '客厅电视音量调到 32%', '把客厅空调调到 26 度', '打开客厅主灯'].map((sample) => (
                    <button
                      key={sample}
                      type="button"
                      onClick={() => void sendUtterance(sample)}
                      className="rounded-full border border-border-default bg-bg-surface px-2.5 py-1 text-[11px] text-text-primary hover:border-accent hover:text-accent"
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
              return (
                <div
                  key={msg.id}
                  className={`flex flex-col ${msg.role === 'user' ? 'items-end' : 'items-start'}`}
                >
                  <div
                    className={`max-w-[92%] rounded-xl px-3 py-2 ${
                      msg.role === 'user'
                        ? 'bg-accent text-white'
                        : 'border border-border-default bg-bg-app text-text-primary'
                    }`}
                  >
                    {msg.role === 'assistant' ? (
                      <div className="mb-1 flex items-center gap-1.5 text-[10px] text-text-muted">
                        <span>由程序生成</span>
                        {msg.source ? (
                          <span className="rounded bg-bg-subtle px-1 py-0.2">
                            {msg.source === 'deepseek' ? '外部模型' : '本地解析'}
                          </span>
                        ) : null}
                      </div>
                    ) : null}

                    <div className="whitespace-pre-wrap break-words leading-relaxed">{msg.text}</div>

                    {/* 歧义候选点选（FR-8.6） */}
                    {pr?.status === 'clarify' && !msg.cancelled && pr.clarifyOptions && pr.clarifyOptions.length > 0 ? (
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {pr.clarifyOptions.map((opt) => (
                          <button
                            key={opt.itemId}
                            type="button"
                            disabled={sending}
                            onClick={() => void sendUtterance(msg.utterance ?? '', opt.itemId)}
                            className="rounded-md border border-accent/40 bg-accent/10 px-2 py-1 text-[11px] font-medium text-accent hover:bg-accent/20"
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

                    {/* 四元组确认卡片 + 高危二次确认（FR-8.2 / FR-8.5） */}
                    {pr?.status === 'confirm' ? (
                      <div className="mt-2 rounded-lg border border-border-default bg-bg-surface p-2">
                        {pr.highRisk ? (
                          <div className="mb-2 flex items-start gap-1.5 rounded-md bg-amber-500/10 p-1.5 text-[11px] text-amber-700 dark:text-amber-300">
                            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                            <span>{pr.highRiskReason || '该操作属于高危操作，请二次确认。'}</span>
                          </div>
                        ) : null}

                        {(pr.actions?.length ?? 0) > 0 ? (
                          <ul className="mb-2 space-y-1">
                            {pr.actions.map((a, idx) => (
                              <li
                                key={`${a.itemId}-${a.capabilityKey}-${idx}`}
                                className="flex flex-wrap items-center justify-between gap-2 text-[11px]"
                              >
                                <span className="break-words font-medium text-text-primary">
                                  {a.roomName ? `${a.roomName} · ` : ''}
                                  {a.itemName}
                                </span>
                                <span className="shrink-0 rounded bg-accent/10 px-1.5 py-0.5 text-accent">
                                  {a.capabilityName} · {previousReading(msg.preview?.[idx]?.previous, a.unit)} → {a.displayValue}
                                </span>
                              </li>
                            ))}
                          </ul>
                        ) : null}

                        {msg.executed ? (
                          <div className="flex items-center gap-1 text-[11px] text-emerald-600">
                            <Check className="h-3.5 w-3.5" />
                            <span>{msg.outcome || '已执行'}</span>
                          </div>
                        ) : msg.cancelled ? (
                          <div role="status" className="text-[11px] text-text-muted">{msg.outcome || '已取消'}</div>
                        ) : blocked ? (
                          <p role="status" className="text-xs text-status-warning">{blocked}</p>
                        ) : (
                          <>
                          <p className="my-2 text-[11px] text-text-muted">5 分钟内单次有效。如需调整，请重新输入。</p>
                          {pr.highRisk && <label className="my-2 flex items-start gap-1.5 text-xs">
                            <input type="checkbox" className="accent-accent" checked={reviewedId === msg.id}
                              onChange={(e) => setReviewedId(e.target.checked ? msg.id : undefined)} />
                            我已核对影响范围和当前安全条件
                          </label>}
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={!!executingId || sending || (pr.highRisk && reviewedId !== msg.id)}
                              onClick={() => void handleConfirmExecute(msg)}
                              className={`flex min-h-9 flex-1 items-center justify-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-white disabled:opacity-50 ${
                                pr.highRisk
                                  ? 'bg-amber-600 hover:bg-amber-700'
                                  : 'bg-accent hover:opacity-90'
                              }`}
                            >
                              {executingId === msg.id ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <Check className="h-3 w-3" />
                              )}
                              <span>{pr.highRisk ? '高危二次确认执行' : '确认执行'}</span>
                            </button>
                            <button
                              type="button"
                              disabled={!!executingId}
                              onClick={() => handleCancelAction(msg.id)}
                              className="rounded-md border border-border-default px-2 py-1 text-[11px] text-text-secondary hover:bg-bg-subtle"
                            >
                              取消
                            </button>
                          </div>
                          </>
                        )}
                      </div>
                    ) : null}
                  </div>
                </div>
              )
            })}
          </div>

          {/* 输入框 */}
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void sendUtterance(input)
            }}
            className="flex items-center gap-1.5 border-t border-border-default bg-bg-surface p-2"
          >
            <input
              ref={inputRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="说一句话控制设备（如：把客厅空调调到26度）"
              maxLength={200}
              className="flex-1 rounded-lg border border-border-default bg-bg-app px-2.5 py-1.5 text-xs text-text-primary outline-none focus:border-accent"
            />
            <button
              type="submit"
              disabled={sending || !!executingId || !input.trim()}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-accent text-white disabled:opacity-45"
              aria-label="发送指令"
            >
              {sending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
            </button>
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
                    className="flex-1 rounded-md bg-accent px-2 py-1 text-[11px] font-medium text-white hover:opacity-90"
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
    </PopoverContent>
  )
}
