import { getButlerModel, providerLabels, type ButlerModelStatus } from '../../api/client.ts'
import { useState, useEffect } from 'react'
import { Info, ShieldCheck, Sparkles } from 'lucide-react'

/** 只在本次预览存活期间授权。返回、关闭或提交都会卸载并丢弃勾选。 */
export default function ExternalReview({
  question,
  onCancel,
  onConfirm,
}: {
  question: string
  onCancel: () => void
  onConfirm: (question: string, target: ButlerModelStatus) => void
}) {
  const [target, setTarget] = useState<ButlerModelStatus>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let live = true
    getButlerModel()
      .then((m) => {
        if (live) setTarget(m)
      })
      .catch(() => {
        if (live) setFailed(true)
      })
    return () => {
      live = false
    }
  }, [])
  const [agreed, setAgreed] = useState(false)
  return (
    <section
      aria-label="外发预览"
      className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3.5 text-xs leading-relaxed text-text-secondary"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-sm font-semibold text-text-primary">
          <ShieldCheck className="h-4 w-4 shrink-0 text-accent" />
          <span>外发预览 · 核对发送内容</span>
        </h3>
        <span
          className="inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium"
          style={{
            backgroundColor: 'var(--butler-ext-bg)',
            color: 'var(--butler-ext-text)',
            borderColor: 'var(--butler-ext-border)',
          }}
        >
          <Sparkles className="h-2.5 w-2.5" />
          {failed
            ? '无法读取配置'
            : target?.configured
              ? providerLabels[target.provider] + ' · ' + target.model
              : target
                ? '请先配置模型'
                : '读取模型…'}
        </span>
      </div>

      <div className="rounded-lg border border-border-default bg-bg-app p-3">
        <div className="mb-1 text-[11px] font-medium text-text-muted">本次提问全文</div>
        <blockquote className="max-h-28 overflow-y-auto whitespace-pre-wrap break-words text-xs font-medium leading-relaxed text-text-primary">
          {question}
        </blockquote>
      </div>

      <p className="text-[11px] leading-relaxed text-text-secondary">
        即使只问一盏灯，外部模型也可能收到你可见的其他设备的
        <strong className="font-semibold text-text-primary">名称、类型、房间名和临时代号</strong>
        。系统不附加真实设备编号、历史对话、图片或实时读数。
      </p>

      <div
        className="flex items-start gap-2 rounded-lg border px-2.5 py-2 text-[11px] leading-relaxed"
        style={{
          backgroundColor: 'var(--butler-info-bg)',
          color: 'var(--butler-info-text)',
          borderColor: 'var(--butler-info-border)',
        }}
      >
        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 opacity-80" />
        <span>
          若提问、设备名或房间名含有姓名、门牌号、口令等隐私，这些内容也会一并发出。请先修改，或返回使用本地解析。
        </span>
      </div>

      <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-border-default bg-bg-app/60 px-2.5 py-2 text-text-primary transition-colors hover:bg-bg-subtle">
        <input
          type="checkbox"
          className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-accent"
          checked={agreed}
          onChange={(e) => setAgreed(e.target.checked)}
        />
        <span className="leading-snug">仅允许本次外发提问和上述设备信息</span>
      </label>

      <div className="mt-auto space-y-2 pt-1">
        <div className="flex gap-2">
          <button
            type="button"
            className="min-h-9 flex-1 rounded-lg border border-border-default bg-bg-surface px-3 text-xs font-medium text-text-primary transition-colors hover:bg-bg-subtle"
            onClick={onCancel}
          >
            返回编辑
          </button>
          <button
            type="button"
            className="min-h-9 flex-1 rounded-lg bg-accent px-3 text-xs font-medium text-accent-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
            disabled={!agreed || !target?.configured}
            onClick={() => {
              if (agreed && target?.configured) onConfirm(question, target)
            }}
          >
            确认外发
          </button>
        </div>
        <p className="text-center text-[11px] text-text-muted">外发只用于意图解析，控制设备仍需另行确认。</p>
      </div>
    </section>
  )
}
