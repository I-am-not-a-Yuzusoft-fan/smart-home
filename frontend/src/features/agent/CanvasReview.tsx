import { useState } from 'react'
import { capturePlanGuard } from '../../api/planSession'
import type { AssistantScope } from './AgentProvider'
import { canvasThumbnail } from './inference'

export function wantsCanvasReview(text: string) {
  return (
    !/不要|不用|别发|先别|不必|不想/.test(text) &&
    /(?:看一?下|看一?看|看清|看图|观察|对照|对比|核对|复核|检查|瞧瞧|读一下).{0,12}(?:画布|户型图|平面图|底图|这张图|当前画面|实际布局)|(?:画布|平面图|户型图|这张图).{0,8}(?:看一?下|看一?看|复核|对照|看见|看到)/.test(
      text,
    )
  )
}
export type CanvasShot = { jpeg?: string; prompt: string; current: () => boolean; session: number; problem?: string }
export function takeCanvasShot(scope: AssistantScope, input: string, session: number): CanvasShot {
  const prompt = input.trim() || '请对照当前画布与户型数据，检查家具摆放、桌上物品及可能的错位。'
  const current = capturePlanGuard()
  const base = { prompt, current, session }
  if (!scope.captureCanvas) return { ...base, problem: '请先切到二维视图，再查看画布。' }
  if (!current() || !scope.canEdit) return { ...base, problem: '户型还在保存或读取，请稍后再试。' }
  try {
    const canvas = scope.captureCanvas()
    if (canvas && canvas.width > 0 && canvas.height > 0) return { ...base, jpeg: canvasThumbnail(canvas) }
  } catch {
    /* Do not fall back to sending the underlying file. */
  }
  return { ...base, problem: '没能读取二维画布。你可以调整缩放、重新打开二维视图后再试。' }
}
export default function CanvasReview({
  shot,
  model,
  send,
  cancel,
  refresh,
}: {
  shot: CanvasShot
  model: string
  send: (text: string) => void
  cancel: () => void
  refresh: (text: string) => void
}) {
  const [prompt, setPrompt] = useState(shot.prompt)
  const stale = !shot.current()
  return (
    <section
      aria-label="画布复核预览"
      className="min-h-0 flex-1 space-y-2 overflow-y-auto px-3 py-2 text-xs leading-relaxed"
    >
      <h3 className="font-semibold text-text-primary">看画布 · 仅本次复核</h3>
      {shot.jpeg && (
        <img
          alt="待复核的可见画布"
          className="max-h-52 w-full rounded-lg border border-border-default bg-white object-contain"
          src={'data:image/jpeg;base64,' + shot.jpeg}
        />
      )}
      <p className="text-text-secondary">
        {shot.problem ||
          (stale
            ? '画布已经变化，请重新截取。'
            : '将这张二维缩略图、你的问题、已授权的画布数据和相关对话发给 ' +
              model +
              '。图中可能包含底图或文字。只会回答，不修改户型或控制设备。')}
      </p>
      <textarea
        aria-label="画布复核问题"
        className="w-full rounded-lg border border-border-default bg-bg-app p-2 text-text-primary"
        rows={2}
        maxLength={4000}
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
      />
      <div className="flex flex-wrap items-center justify-end gap-2">
        <button type="button" className="rounded-lg border border-border-default px-3 py-2" onClick={cancel}>
          取消
        </button>
        <button
          type="button"
          className="rounded-lg border border-border-default px-3 py-2"
          onClick={() => refresh(prompt)}
        >
          重新截取
        </button>
        <button
          type="button"
          disabled={!shot.jpeg || !prompt.trim() || stale}
          onClick={() => send(prompt.trim())}
          className="rounded-lg bg-accent px-3 py-2 font-medium text-accent-foreground disabled:opacity-50"
        >
          确认发送画布
        </button>
      </div>
    </section>
  )
}
