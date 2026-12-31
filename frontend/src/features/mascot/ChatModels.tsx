import { useEffect, useState } from 'react'
import { accessSignal } from '../../api/sessionBoundary.ts'
import { appendDot, dotText, dotTurns, rememberDotTurn, type DotLine, type DotTranscript } from './threadRecall.ts'
export type { DotLine } from './threadRecall.ts'
import { channelKey, readTab, writeTab, useThread } from './sessionChat.ts'
import { Check, Cloud, Cpu, KeyRound } from 'lucide-react'
import {
  getButlerModel,
  providerLabels,
  selectModelVersion,
  type ButlerModelStatus,
  type ModelProvider,
} from '../../api/client.ts'

export const catalog = {
  deepseek: ['deepseek-flash', 'deepseek-v4-pro'],
  openai: ['gpt-4.1-mini', 'gpt-4.1'],
  gemini: ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite'],
}
export type KeyProvider = keyof typeof catalog
export const keyProviders = Object.keys(catalog) as KeyProvider[]
const modelChangeEvent = 'butler-keys-updated'

// No credential, identifier, transcript or content crosses tabs.
export function notifyModelChange() {
  window.dispatchEvent(new Event(modelChangeEvent))
  try {
    localStorage.setItem(modelChangeEvent, String(Date.now()))
  } catch {
    /* server also checks key revision */
  }
}

type Approval = { canvas: boolean; devices: boolean; session: number }
export type ChatRoute = {
  dot?: DotTranscript & {
    append: (line: DotLine) => void
    remember: (text: string) => void
    historyFor?: (prompt: string) => string[]
    published?: (id: string | undefined) => void
    clear: () => void
  }
  target?: ButlerModelStatus
  direct: boolean
  canvas?: boolean
  devices: boolean
  session: number
}
type Selection = { provider: ModelProvider; model: string }
const preference = (account: string) => 'smarthome:butler-model:' + account
function versions(option: ButlerModelStatus) {
  return option.provider === 'custom' ? [option.model] : catalog[option.provider]
}

export function useChatModels(account: string | undefined, scope: string, open: boolean, canEdit: boolean) {
  const [choices, setChoices] = useState<ButlerModelStatus[]>([])
  const [selection, setSelection] = useState<Selection>()
  const [failed, setFailed] = useState(false)
  const [revision, reload] = useState(0)
  const [approval, approve] = useState<Approval>()
  const [review, setReview] = useState(false)
  const [requested, request] = useState(open)
  const [login, setLogin] = useState('')
  const [access] = useState(accessSignal)
  const pref = preference(scope)
  const grant = login ? channelKey(scope, login) + ':mode' : ''
  useEffect(() => {
    if (open) request(true)
    else setReview(false)
  }, [open])
  useEffect(() => {
    if (!requested || !account) return
    let current = true
    approve(undefined)
    setReview(false)
    setChoices([])
    setSelection(undefined)
    setFailed(false)
    function refresh() {
      reload((n) => n + 1)
    }
    const sync = (e: StorageEvent) => {
      if (e.key === modelChangeEvent) refresh()
    }
    window.addEventListener(modelChangeEvent, refresh)
    window.addEventListener('storage', sync)
    const pending = new AbortController()
    getButlerModel(account, AbortSignal.any([pending.signal, access, AbortSignal.timeout(10000)]))
      .then((status) => {
        if (!current || access.aborted) return
        const options = status.providers ?? [status]
        const saved = readTab(pref) as Selection | null
        const option = options.find((o) => o.provider === saved?.provider)
        const chosen = saved && option && versions(option).includes(saved.model) ? saved : status
        const selected = options.find((o) => o.provider === chosen.provider)
        const session = status.chatScope ?? ''
        setChoices(options)
        setSelection(chosen)
        setLogin(session)
        const key = channelKey(scope, session) + ':mode'
        // Store only the approved route and scope. Always recompute capabilities
        // and make a fresh in-memory review epoch. One-shot grants never resume.
        const prior = readTab(key) as
          | (Selection & { personal: boolean; canvas: boolean; history?: string; keyRevision?: string })
          | null
        if (
          session &&
          !revision &&
          selected?.configured &&
          prior?.provider === chosen.provider &&
          prior.model === chosen.model &&
          prior.personal === selected.personal &&
          prior.canvas === canEdit
        ) {
          // The original approval covered four turns. Ask once before
          // expanding that scope, without erasing the existing API chat.
          if (prior.history === 'session' && prior.keyRevision === selected.keyRevision)
            approve({ session: Date.now(), canvas: canEdit, devices: true })
          else {
            writeTab(key, undefined)
            setReview(true)
          }
        } else writeTab(key, undefined)
      })
      .catch(() => {
        if (current && !access.aborted) setFailed(true)
      })
    return () => {
      current = false
      pending.abort()
      window.removeEventListener(modelChangeEvent, refresh)
      window.removeEventListener('storage', sync)
    }
  }, [account, scope, requested, revision, access, canEdit, pref])
  const option = choices.find((o) => o.provider === selection?.provider)
  const target = option && selection ? selectModelVersion(option, selection.model) : undefined
  function setApproval(next?: Approval) {
    if (access.aborted) return
    if (grant)
      writeTab(
        grant,
        next && target
          ? {
              provider: target.provider,
              model: target.model,
              personal: target.personal,
              canvas: next.canvas,
              history: 'session',
              keyRevision: target.keyRevision,
            }
          : undefined,
      )
    approve(next)
  }
  function select(next: Selection) {
    if (!account || access.aborted) return
    const choice = { provider: next.provider, model: next.model }
    writeTab(pref, choice)
    setSelection(choice)
    if (approval) {
      setApproval(undefined)
      setReview(true)
    }
  }
  const direct = !!(approval && target?.configured)
  const thread = channelKey(scope, login, direct ? target : undefined)
  const [dot, updateDot, dotRetention] = useThread(thread + ':dot', dotText)
  const route: ChatRoute = {
    dot: {
      ...dot,
      history: direct ? dot.history : [],
      historyFor: (prompt) => (direct ? dotTurns(dot.history, prompt, target?.historyBytes) : []),
      append: (line) => updateDot((d) => appendDot(d, line)),
      remember: (text) => {
        if (direct) updateDot((d) => rememberDotTurn(d, text))
      },
      published: (id) => updateDot((d) => ({ ...d, publishedRoutineId: id })),
      clear: () => updateDot({ messages: [], history: [] }),
    },
    target,
    direct,
    canvas: !!approval?.canvas,
    devices: !!approval?.devices,
    session: approval?.session ?? 0,
  }
  return {
    route,
    dotRetention,
    choices,
    select,
    failed,
    review,
    setReview,
    setApproval,
    thread,
    loading: open && !!account && !failed && !target,
    retry: () => reload((n) => n + 1),
  }
}

const control =
  'min-w-0 h-8 rounded-lg border border-border-default bg-bg-surface px-1.5 text-xs text-text-primary outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-60'
export function ChatModels({
  models,
  canShareCanvas,
  disabled,
  openKeys,
}: {
  canShareCanvas?: boolean
  models: ReturnType<typeof useChatModels>
  disabled: boolean
  openKeys: () => void
}) {
  const {
    route: { target, direct },
    choices,
    select,
    failed,
    review,
    setReview,
    setApproval,
  } = models
  if (!target)
    return (
      <div className="px-3 py-2 text-xs text-text-secondary">
        {failed ? (
          <button type="button" onClick={models.retry}>
            模型配置读取失败，点击重试
          </button>
        ) : (
          '正在读取可用模型…'
        )}
      </div>
    )
  const label = providerLabels[target.provider]
  return (
    <div data-chat-models="" className="shrink-0 border-b border-border-default px-3 py-2 max-[359px]:px-2">
      <div className="grid grid-cols-[minmax(88px,1fr)_minmax(0,1.65fr)_auto] gap-1.5">
        <select
          className={control}
          aria-label="服务商"
          title={label}
          disabled={disabled || review}
          value={target.provider}
          onChange={(e) => {
            const next = choices.find((o) => o.provider === e.target.value)
            if (next) select(next)
          }}
        >
          {choices.map((o) => (
            <option key={o.provider} value={o.provider}>
              {providerLabels[o.provider]}
              {o.configured ? '' : ' · 未配置'}
            </option>
          ))}
        </select>
        <select
          className={control}
          aria-label="模型版本"
          data-model-version=""
          title={target.model + (target.vision ? ' · 支持识图' : ' · 仅文字与几何')}
          disabled={disabled || review}
          value={target.model}
          onChange={(e) => select({ ...target, model: e.target.value })}
        >
          {versions(target).map((m) => (
            <option key={m} value={m}>
              {m}
              {selectModelVersion(target, m).vision ? ' · 识图' : ''}
            </option>
          ))}
        </select>
        <button
          type="button"
          role="switch"
          aria-label="全程 AI"
          aria-checked={direct}
          disabled={disabled || review}
          onClick={() => {
            if (direct) {
              setApproval(undefined)
            } else setReview(true)
          }}
          title={direct ? '关闭全程 AI，恢复本地处理' : '开启全程 AI，直接与所选模型对话'}
          className="flex h-8 items-center gap-1 max-[359px]:[&>svg]:hidden rounded-lg border border-border-default bg-bg-subtle px-2 text-xs font-medium text-text-secondary hover:text-accent aria-checked:border-accent aria-checked:bg-accent-soft aria-checked:text-accent disabled:opacity-60"
        >
          {direct ? <Check size={13} /> : <Cloud size={13} />}全程 AI
        </button>
      </div>
      {review && (
        <section
          aria-label="开启全程 AI"
          className="absolute inset-x-2 top-1/2 z-20 max-h-[95%] -translate-y-1/2 space-y-3 overflow-y-auto rounded-xl border border-border-default bg-bg-surface p-4 text-xs leading-relaxed text-text-secondary shadow-2xl"
        >
          <h3 className="flex items-center gap-1.5 break-all text-sm font-semibold text-text-primary">
            <Cpu className="shrink-0" size={16} />
            {label} · {target.model}
          </h3>
          {target.configured ? (
            <>
              <p>
                所选模型会收到当前消息、可见设备信息和本次会话的 API
                对话。容量允许时会附上全部可分享的历史，超出时优先保留近期对话和相关旧记录。长对话可能增加费用。切换供应商或模型后，重新授权会沿用此历史。本地对话单独保存。
              </p>
              {canShareCanvas && (
                <div className="rounded-lg border border-accent-border bg-accent-soft p-2 text-text-primary">
                  <strong>授权编辑本家庭的完整画布</strong>
                  <p>
                    共享房间、墙体、门窗、家具、坐标、选中项、设备功能与可见设备的开关、亮度、色温、风速、音量、目标温度和开合读数。绘制、摆放和修改直接保存，可在本页撤回。
                  </p>
                </div>
              )}
              <p>
                删除和设备控制需确认。Dot
                追问任务时会标出关联设备，修改时还会分享该任务的时间、重复方式和步骤。工具受阻时可再请求一次解释，可能额外计费。图片须单次确认。服务不可用时停止，不会自动降级。当前标签页本次登录内，收起、重开或刷新会保留模式。关闭全程
                AI、切换模型或退出登录即结束授权。Dot 仍使用单独的工具权限。
              </p>
            </>
          ) : (
            <p>请先在右上角 Bot 为 {label} 保存 API Key，然后回到聊天选择模型。</p>
          )}
          <div className="flex justify-end gap-2">
            <button
              className={control}
              type="button"
              onClick={() => {
                setReview(false)
              }}
            >
              取消
            </button>
            <button
              type="button"
              className="flex items-center gap-1 rounded-lg bg-accent px-3 py-2 font-medium text-accent-foreground"
              onClick={() => {
                setReview(false)
                if (!target.configured) return openKeys()
                setApproval({ session: Date.now(), devices: true, canvas: !!canShareCanvas })
              }}
            >
              {target.configured ? (
                '开启全程 AI'
              ) : (
                <>
                  <KeyRound size={14} />
                  配置密钥
                </>
              )}
            </button>
          </div>
        </section>
      )}
    </div>
  )
}
