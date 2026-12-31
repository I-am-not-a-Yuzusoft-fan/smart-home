import { ScanLine } from 'lucide-react'
import type { ScanRequest } from './bindingIntent'

export function BindingCard({
  request,
  waiting,
  open,
  cancel,
  available = true,
}: {
  request: ScanRequest
  waiting: boolean
  open: () => void
  cancel: () => void
  available?: boolean
}) {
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
            {request.title} · {available ? '需要绑定' : '连接未启用'}
          </strong>
          <p className="mt-1 leading-5 text-text-secondary">
            {available
              ? (request.itemId ? '请核对设备和画布上的物品。' : '扫码识别型号和摆放要求，再选择画布位置。') +
                '完成后再决定是否移动或控制。'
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
          取消绑定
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
