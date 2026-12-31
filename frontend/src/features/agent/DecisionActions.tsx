import { useState } from 'react'
import { ArrowUp, Check } from 'lucide-react'

type Props = {
  confirm: string
  busy?: boolean
  disabled?: boolean
  danger?: boolean
  onConfirm: () => void
  onReject: () => void
  onRevise?: (prompt: string) => void
  hint?: string
}

export default function DecisionActions({
  confirm,
  busy,
  disabled,
  danger,
  onConfirm,
  onReject,
  onRevise,
  hint,
}: Props) {
  const [text, setText] = useState('')
  const revise = () => {
    if (!busy && text.trim() && onRevise) onRevise(text.trim())
  }
  return (
    <div className="space-y-2 text-xs">
      {onRevise && (
        <div className="flex items-center gap-1 rounded-lg border border-border-default bg-bg-surface px-2 py-1 focus-within:border-accent">
          <textarea
            aria-label="补充修改要求"
            rows={1}
            disabled={busy}
            maxLength={250}
            value={text}
            placeholder={hint ?? '补充要求，让助手修改方案…'}
            className="min-w-0 flex-1 resize-none bg-transparent py-1 leading-5 outline-none [field-sizing:content] max-h-20"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault()
                revise()
              }
            }}
          />
          <button
            type="button"
            disabled={busy || !text.trim()}
            aria-label="修改方案"
            title="发送修改要求，不执行原方案"
            onClick={revise}
            className="rounded-md bg-accent p-1.5 text-accent-foreground disabled:opacity-40"
          >
            <ArrowUp size={14} />
          </button>
        </div>
      )}
      <div className="grid grid-cols-2 gap-2">
        <button
          type="button"
          disabled={busy}
          title="拒绝本次方案"
          className="min-h-8 rounded-lg border border-border-default bg-bg-surface px-2 font-medium text-text-primary hover:bg-bg-subtle disabled:opacity-50"
          onClick={onReject}
        >
          拒绝
        </button>
        <button
          type="button"
          disabled={busy || disabled || !!text.trim()}
          onClick={onConfirm}
          className={
            'inline-flex min-h-8 items-center justify-center gap-1 rounded-lg px-2 font-medium disabled:opacity-45 ' +
            (danger ? 'bg-red-700 text-white' : 'bg-accent text-accent-foreground')
          }
        >
          <Check size={14} />
          {confirm}
        </button>
      </div>
    </div>
  )
}
