import { useEffect, useState } from 'react'
import { Check, Cloud, Cpu, KeyRound } from 'lucide-react'
import { getButlerModel, providerLabels, selectModelVersion, type ButlerModelStatus, type ModelProvider } from '../../api/client.ts'

export const catalog = {
  deepseek: ['deepseek-flash', 'deepseek-v4-pro'],
  openai: ['gpt-4.1-mini', 'gpt-4.1'],
  gemini: ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite'],
}
export type KeyProvider = keyof typeof catalog
export const keyProviders = Object.keys(catalog) as KeyProvider[]
export const modelChangeEvent = 'butler-keys-updated'

export type DotLine = { user?: boolean; text: string; privateRevision?: number }
type DotTranscript = { messages: DotLine[]; history: string[] }
type Approval = { canvas: boolean; devices: boolean; session: number; dot?: DotTranscript }
export type ChatRoute = {
  dot?: DotTranscript & {
    append: (line: DotLine) => void
    remember: (text: string) => void
  }
  target?: ButlerModelStatus
  direct: boolean
  canvas?: boolean
  devices: boolean
  session: number
}
type Selection = { provider: ModelProvider; model: string }
const preference = (account: string) => 'butler:model:' + account
function versions(option: ButlerModelStatus) {
  return option.provider === 'custom' ? [option.model] : catalog[option.provider]
}

export function useChatModels(account?: string) {
  const [choices, setChoices] = useState<ButlerModelStatus[]>([])
  const [selection, setSelection] = useState<Selection>()
  const [failed, setFailed] = useState(false)
  const [revision, reload] = useState(0)
  const [approval, setApproval] = useState<Approval>()
  const [review, setReview] = useState(false)
  useEffect(() => {
    let current = true
    setApproval(undefined)
    setReview(false)
    setChoices([])
    setSelection(undefined)
    setFailed(false)
    if (!account) return
    function refresh() {
      reload((n) => n + 1)
    }
    window.addEventListener(modelChangeEvent, refresh)
    getButlerModel(account)
      .then((status) => {
        if (!current) return
        const options = status.providers ?? [status]
        let chosen: Selection = status
        try {
          const saved = JSON.parse(sessionStorage.getItem(preference(account)) ?? 'null') as Selection | null
          const option = options.find((o) => o.provider === saved?.provider)
          if (saved && option && versions(option).includes(saved.model)) chosen = saved
        } catch {
          /* only the selection is cached */
        }
        setChoices(options)
        setSelection(chosen)
      })
      .catch(() => {
        if (current) setFailed(true)
      })
    return () => {
      current = false
      window.removeEventListener(modelChangeEvent, refresh)
    }
  }, [account, revision])
  const option = choices.find((o) => o.provider === selection?.provider)
  const target = option && selection ? selectModelVersion(option, selection.model) : undefined
  function select(next: Selection) {
    if (!account) return
    const choice = { provider: next.provider, model: next.model }
    try {
      sessionStorage.setItem(preference(account), JSON.stringify(choice))
    } catch {
      /* tab only */
    }
    setSelection(choice)
    if (approval) {
      setApproval(undefined)
      setReview(true)
    }
  }
  // Only text survives a tab switch. Approvals, tokens and open proposals
  // stay in the tool view and are cancelled as soon as that view closes.
  function updateDot(update: (prev: DotTranscript) => DotTranscript) {
    setApproval((old) =>
      old && old.session === approval?.session
        ? { ...old, dot: update(old.dot ?? { messages: [], history: [] }) }
        : old,
    )
  }
  const route: ChatRoute = {
    dot: approval
      ? {
          messages: approval.dot?.messages ?? [],
          history: approval.dot?.history ?? [],
          append: (line) => updateDot((d) => ({ ...d, messages: [...d.messages.slice(-29), line] })),
          remember: (text) => updateDot((d) => ({ ...d, history: [...d.history.slice(-3), text.slice(0, 500)] })),
        }
      : undefined,
    target,
    direct: !!approval,
    canvas: !!approval?.canvas,
    devices: !!approval?.devices,
    session: approval?.session ?? 0,
  }
  return {
    route,
    choices,
    select,
    failed,
    review,
    setReview,
    setApproval,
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
          title={target.model + (target.vision ? " · 支持识图" : " · 仅文字与几何")}
          disabled={disabled || review}
          value={target.model}
          onChange={(e) => select({ ...target, model: e.target.value })}
        >
          {versions(target).map((m) => (
            <option key={m} value={m}>
              {m}{selectModelVersion(target, m).vision ? " · 识图" : ""}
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
                本次聊天会将你的消息、最近四轮对话和可见设备信息发给所选模型，可能产生费用。服务不可用时停止，不会自动降级。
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
                删除和设备控制会先请你确认。原始图片、密钥和私人记忆不随画布发送。关闭聊天或切换模型即结束授权。Dot
                仍使用单独的工具权限。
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
