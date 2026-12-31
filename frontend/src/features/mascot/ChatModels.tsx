import { useEffect, useState } from 'react'
import { Check, Cloud, Cpu, KeyRound } from 'lucide-react'
import { getButlerModel, providerLabels, type ButlerModelStatus, type ModelProvider } from '../../api/client.ts'

export const catalog = {
  deepseek: ['deepseek-flash', 'deepseek-v4-pro'],
  openai: ['gpt-4.1-mini', 'gpt-4.1'],
  gemini: ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite'],
}
export type KeyProvider = keyof typeof catalog
export const keyProviders = Object.keys(catalog) as KeyProvider[]
export const modelChangeEvent = 'butler-keys-updated'

export type ChatRoute = {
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
  const [approval, setApproval] = useState<{ canvas: boolean; devices: boolean; session: number }>()
  const [review, setReview] = useState(false)
  const [canvas, setCanvas] = useState(false)
  const [share, setShare] = useState(false)
  useEffect(() => {
    let current = true
    setApproval(undefined)
    setReview(false)
    setShare(false)
    setCanvas(false)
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
  const target = option && selection ? { ...option, model: selection.model } : undefined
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
      setShare(false)
      setCanvas(false)
      setReview(true)
    }
  }
  const route: ChatRoute = {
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
    share,
    setShare,
    canvas,
    setCanvas,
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
    share,
    setShare,
    canvas,
    setCanvas,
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
    <div className="shrink-0 border-b border-border-default px-3 py-2">
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.65fr)_auto] gap-1.5">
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
          title={target.model}
          disabled={disabled || review}
          value={target.model}
          onChange={(e) => select({ ...target, model: e.target.value })}
        >
          {versions(target).map((m) => (
            <option key={m} value={m}>
              {m}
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
              setShare(false)
              setCanvas(false)
            } else setReview(true)
          }}
          title={direct ? '关闭全程 AI，恢复本地处理' : '开启全程 AI，直接与所选模型对话'}
          className="flex h-8 items-center gap-1 rounded-lg border border-border-default bg-bg-subtle px-2 text-xs font-medium text-text-secondary hover:text-accent aria-checked:border-accent aria-checked:bg-accent-soft aria-checked:text-accent disabled:opacity-60"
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
                本次聊天的文字直接发给该模型，可能产生费用。AI 控制会附上最近四轮直聊，Agent 和 Dot
                会附上各自的近期对话、住宅时间和工具范围。模型失败时停止，不转本地。
              </p>
              <label className="flex items-start gap-2 text-text-primary">
                <input
                  type="checkbox"
                  className="mt-0.5 accent-accent"
                  checked={share}
                  onChange={(e) => setShare(e.target.checked)}
                />
                允许发送可见设备名称、类型和房间。Agent 和 Dot
                在有读取权限时还能查询单件状态和位置。移动家具可选此项或共享户型。
              </label>
              {canShareCanvas && (
                <label className="flex items-start gap-2 text-text-primary">
                  <input
                    type="checkbox"
                    aria-label="共享当前编辑户型"
                    className="mt-0.5 accent-accent"
                    checked={canvas}
                    onChange={(e) => setCanvas(e.target.checked)}
                  />
                  共享当前编辑户型。每次附上墙、门窗、房间轮廓及物品名称、类型、位置和选中项。Agent 和 Dot
                  按工具读取权限提供物品。不含原图或设备状态。
                </label>
              )}
              <p>
                Agent
                按指令绘制和移动后直接保存，可在聊天撤回。附件和私人记忆单独授权，设备操作和提醒仍需确认。关闭窗口即结束授权。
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
                setShare(false)
                setCanvas(false)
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
                setApproval({ session: Date.now(), devices: share, canvas: !!canShareCanvas && canvas })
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
