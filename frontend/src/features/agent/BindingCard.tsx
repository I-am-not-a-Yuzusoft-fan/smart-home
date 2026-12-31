import { ScanLine } from 'lucide-react'
import type { ScanRequest } from './bindingIntent'

export function BindingCard({
  request,
  choices,
  select,
  waiting,
  open,
  cancel,
  available = true,
}: {
  request: ScanRequest
  choices?: ScanRequest[]
  select?: (entry: ScanRequest) => void
  waiting: boolean
  open: () => void
  cancel: () => void
  available?: boolean
}) {
  // A clarification is normally appended as a chat notice. Never expose
  // the picker if one reaches this component.
  if (request.clarification)
    return (
      <section role="status" className="mx-2 mb-2 rounded-xl bg-bg-app p-3 text-xs leading-5 text-text-primary">
        {request.clarification}
        <button type="button" onClick={cancel} className="ml-2 text-accent">
          返回对话
        </button>
      </section>
    )
  return (
    <section
      aria-label="等待设备绑定"
      className="mx-2 mb-2 max-h-[52%] shrink-0 overflow-y-auto rounded-xl border border-border-default bg-bg-app p-3 text-xs text-text-primary"
    >
      <div className="flex items-start gap-2">
        <span className="rounded-lg bg-accent/10 p-2 text-accent">
          <ScanLine className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <strong className="block break-words leading-5">
            {choices ? '导入清单中的米家设备' : request.title} · {available ? '需要绑定' : '连接未启用'}
          </strong>
          {choices &&
            (choices.length > 1 ? (
              <select
                className="mt-1 w-full min-w-0 rounded-md border border-border-default bg-bg-app px-2 py-1.5 text-text-primary"
                aria-label="选择待绑定的导入设备"
                disabled={waiting}
                value={choices.indexOf(request)}
                onChange={(e) => {
                  const next = choices[Number(e.target.value)]
                  if (next) select?.(next)
                }}
              >
                {choices.map((entry, i) => (
                  <option key={i} value={i}>
                    {i + 1} · {entry.title}
                  </option>
                ))}
              </select>
            ) : (
              <p className="mt-1 break-all">{request.title}</p>
            ))}
          <p className="mt-1 leading-5 text-text-secondary">
            {available
              ? choices
                ? (request.point ? '扫码后核对型号和原位置。' : '扫码后选择位置。') + '跳过不影响已导入的物品。'
                : (request.itemId ? '请核对设备和画布上的物品。' : '扫码识别型号和摆放要求，再选择画布位置。') +
                  '完成后再决定是否移动或控制。'
              : choices
                ? '米家连接未启用。可以跳过扫码，已导入的物品会保留。'
                : '本次部署未启用米家连接。可以查看接入说明，或取消后继续聊天。'}
          </p>
        </div>
      </div>
      <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          disabled={waiting}
          className="rounded-md px-3 py-2 text-text-secondary hover:bg-bg-subtle disabled:opacity-60"
          onClick={cancel}
        >
          {choices ? '跳过待绑定设备' : '取消绑定'}
        </button>
        <button
          type="button"
          disabled={waiting}
          className="rounded-lg bg-accent px-3 py-2 font-medium text-white hover:brightness-105 disabled:opacity-70"
          onClick={open}
        >
          {available ? (waiting ? '等待扫码结果…' : '打开设备绑定') : '查看接入说明'}
        </button>
      </div>
    </section>
  )
}
