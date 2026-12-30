import { useState } from 'react'
import { ShieldCheck } from 'lucide-react'

/** 只在本次预览存活期间授权。返回、关闭或提交都会卸载并丢弃勾选。 */
export default function ExternalReview({ question, onCancel, onConfirm }: {
  question: string
  onCancel: () => void
  onConfirm: (question: string) => void
}) {
  const [agreed, setAgreed] = useState(false)
  return (
    <section aria-label="外发预览" className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3 text-xs leading-relaxed text-text-secondary">
      <h3 className="flex items-center gap-1.5 font-semibold text-text-primary">
        <ShieldCheck size={15} />核对发给外部模型的内容
      </h3>
      <div>
        <p>本次提问全文</p>
        <blockquote className="mt-1 whitespace-pre-wrap break-words rounded-lg border border-border-default bg-bg-app p-2 text-text-primary">{question}</blockquote>
      </div>
      <p>即使只问一盏灯，外部模型也可能收到你可见的其他设备的<strong>名称、类型、房间名和临时代号</strong>。系统不附加真实设备编号、历史对话、图片或实时读数。</p>
      <p className="rounded-lg bg-amber-500/10 p-2 text-amber-800 dark:text-amber-200">若提问、设备名或房间名含有姓名、门牌号、口令等隐私，这些内容也会发出。请先修改，或返回使用本地解析。</p>
      <label className="flex cursor-pointer items-start gap-2 text-text-primary">
        <input type="checkbox" className="mt-0.5 shrink-0 accent-accent" checked={agreed}
          onChange={(e) => setAgreed(e.target.checked)} />
        仅允许本次外发提问和上述设备信息
      </label>
      <div className="mt-auto flex gap-2">
        <button type="button" className="min-h-10 flex-1 rounded-lg border border-border-default hover:bg-bg-subtle" onClick={onCancel}>返回编辑</button>
        <button type="button" className="min-h-10 flex-1 rounded-lg bg-accent font-medium text-white disabled:opacity-45"
          disabled={!agreed} onClick={() => { if (agreed) onConfirm(question) }}>确认外发</button>
      </div>
      <p className="text-[11px]">外发只用于解析，控制设备仍需另行确认。</p>
    </section>
  )
}
