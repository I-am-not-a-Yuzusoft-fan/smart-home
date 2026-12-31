import { useEffect, useState } from 'react'
import { getButlerModel, providerLabels, type ButlerModelStatus } from '../../api/client.ts'
import { Button } from '../../components/ui/button.tsx'
import type { Dashboard } from './client.ts'
import { inferInput, type InferenceInput, type Inquiry, type Share } from './inference.ts'

export default function InferenceReview({
  question,
  data,
  busy,
  onCancel,
  onSubmit,
}: {
  question: Inquiry
  data: Dashboard
  busy: boolean
  onCancel: () => void
  onSubmit: (v: InferenceInput) => void
}) {
  const [target, setTarget] = useState<ButlerModelStatus>()
  const [failed, setFailed] = useState(false)
  const [share, setShare] = useState<Share>({})
  const { draft, history, image, mode } = question
  useEffect(() => {
    let live = true
    getButlerModel()
      .then((value) => {
        if (live) setTarget(value)
      })
      .catch(() => {
        if (live) setFailed(true)
      })
    return () => {
      live = false
    }
  }, [])
  function choice(key: keyof Share, label: string) {
    return (
      <label className="flex items-start gap-2 py-1.5 text-text-primary">
        <input
          type="checkbox"
          className="mt-0.5 accent-accent"
          checked={!!share[key]}
          disabled={busy}
          onChange={(e) => setShare({ ...share, [key]: e.target.checked })}
        />
        {label}
      </label>
    )
  }
  const needImage = draft && !draft.walls.length && !draft.append && image
  const ready = target?.configured && (!needImage || share.image)
  return (
    <section aria-label="模型外发预览" className="min-h-0 flex flex-1 flex-col gap-2 p-3 text-xs text-text-secondary">
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain break-words leading-relaxed">
        <h3 className="font-semibold text-sm text-text-primary">本次外发预览</h3>
        <p>
          {target?.configured
            ? providerLabels[target.provider] + ' · ' + target.model
            : failed
              ? '暂时无法读取模型配置。'
              : target
                ? '请先在右上角 Bot 的模型设置中配置供应商和密钥。'
                : '正在读取配置…'}
        </p>
        <blockquote className="whitespace-pre-wrap rounded-lg border border-border-default bg-bg-app p-2 text-text-primary">
          {question.prompt}
        </blockquote>
        <p>将附带住宅当地时间及可用工具。模型最多请求两次，可能产生费用。请检查姓名、地址等隐私。</p>
        {draft && (
          <p>
            含本次草稿的 {draft.walls.length} 面墙、门窗、{draft.items?.length ?? 0}{' '}
            件物品的名称、类型、房间名及坐标。不会发送原始 JSON。
          </p>
        )}
        {image &&
          (target?.vision ? (
            <>
              {choice('image', '附上这张户型缩略图供视觉分析')}
              <img
                alt="可选的外发缩略图"
                className="max-h-32 rounded-md bg-white object-contain"
                src={'data:image/jpeg;base64,' + image}
              />
              {needImage && <p>本地没有可用墙线，需勾选缩略图后才能识图。</p>}
            </>
          ) : (
            <p>此配置不发送图片，仅使用文字和现有坐标。{needImage ? '请切换至支持图片的模型。' : ''}</p>
          ))}
        {!draft &&
          data.tools.inventory &&
          choice('inventory', '附上可见物品的名称、类型、房间，允许查询单件状态、坐标与更新时间')}
        {!draft &&
          mode === 'dot' &&
          data.tools.memory &&
          choice('memory', '附上个人记忆、提醒，以及所选清单的物品备注和已授权的习惯建议')}
        {!!history.length && (
          <>
            {choice('history', '附上最近 ' + history.length + ' 条本人的提问')}
            {share.history && (
              <ol className="space-y-1 rounded-lg bg-bg-subtle p-2">
                {history.map((s, i) => (
                  <li key={i}>{s}</li>
                ))}
              </ol>
            )}
          </>
        )}
        <p>模型只能提出方案，修改和控制均须另行确认。取消不会触发新的请求。</p>
      </div>
      <div className="grid shrink-0 grid-cols-2 gap-2">
        <Button size="sm" onClick={onCancel} disabled={busy}>
          返回编辑
        </Button>
        <Button
          size="sm"
          variant="default"
          disabled={busy || !ready}
          onClick={() => {
            if (ready && target) onSubmit(inferInput({ ...question, target }, share))
          }}
        >
          {busy ? '正在规划…' : '确认外发'}
        </Button>
      </div>
    </section>
  )
}
