import { useState } from 'react'
import { Clock3 } from 'lucide-react'
import { minuteText, type Routine } from './client'
import { repeatLabel } from './routines'
import DecisionActions from './DecisionActions'

export function RoutineSummary({ routine: r }: { routine: Routine }) {
  return (
    <div className="space-y-2 text-xs">
      <header className="flex items-center gap-1.5 break-all font-semibold">
        <Clock3 size={15} className="shrink-0" />
        {r.title}
      </header>
      <p className="text-text-secondary">
        {repeatLabel[r.repeat]} · {r.zone} · {r.start} 起
      </p>
      <ol className="space-y-2 border-l-2 border-accent/30 pl-2">
        {r.actions.map((a, n) => {
          const target = r.targets[n]
          const position = ['smart_window', 'curtain'].includes(target.type)
          return (
            <li key={n} className="flex items-start gap-2">
              <time className="font-mono tabular-nums text-accent">{minuteText(a.minute)}</time>
              <span className="min-w-0 flex-1 break-words">
                {target.type === 'mijia_desk_lamp' ? '【真机】' : ''}
                {[target.room, target.name].filter(Boolean).join(' · ')}
              </span>
              <strong>{position ? (a.on ? '全开' : '全关') : a.on ? '开启' : '关闭'}</strong>
            </li>
          )
        })}
      </ol>
    </div>
  )
}
type Props = {
  routines: Routine[]
  busy: boolean
  onPause: (r: Routine) => void
  onDelete: (r: Routine) => void
  onEdit?: (r: Routine) => void
  onRestore?: (r: Routine) => void
  onRefresh: () => void
}
export function RoutineList({ routines, busy, onPause, onDelete, onEdit, onRefresh, onRestore }: Props) {
  const [remove, setRemove] = useState<string>()
  const btn = 'min-h-8 rounded-md border border-border-default px-2 py-1 hover:bg-bg-subtle disabled:opacity-40'
  return (
    <div className="space-y-3 text-xs">
      <div className="flex items-center justify-between">
        <span>{routines.length} / 16 个任务</span>
        <button type="button" className={btn} disabled={busy} onClick={onRefresh}>
          刷新结果
        </button>
      </div>
      {!routines.length && (
        <p>在 Dot 对话里输入「帮我每天 9:00 关灯」或「帮我配置一套 5 点回家流程」。确认发布后由服务端定时运行。</p>
      )}
      {routines.map((r) => (
        <section className="space-y-2 rounded-lg border border-border-default bg-bg-app p-3" key={r.id}>
          <div className="flex items-center justify-between">
            <span className="font-medium">
              {r.paused
                ? '已暂停'
                : r.repeat === 'once' && r.status === 'ok' && r.completed === r.actions.length
                  ? '已完成'
                  : '已发布'}
            </span>
          </div>
          <RoutineSummary routine={r} />
          {r.status && (
            <p className="text-text-secondary">
              上次 {r.lastDate} {r.lastSlot >= 0 ? minuteText(r.lastSlot) : ''} ·{' '}
              {
                {
                  running: '执行中或结果待核对',
                  ok: '已执行',
                  missed: '错过时间，未补发',
                  blocked: '已中止，请核对授权、设备和占用保护',
                }[r.status]
              }{' '}
              · {r.completed}/{r.actions.length} 步
            </p>
          )}
          {remove === r.id ? (
            <DecisionActions
              confirm="确认删除"
              danger
              busy={busy}
              onReject={() => setRemove(undefined)}
              onConfirm={() => onDelete(r)}
            />
          ) : (
            <div className="flex flex-wrap gap-2">
              {!r.paused && (
                <button type="button" className={btn} disabled={busy} onClick={() => onPause(r)}>
                  暂停任务
                </button>
              )}
              {onEdit || (r.paused && onRestore) ? (
                <button type="button" className={btn} disabled={busy} onClick={() => (onEdit ?? onRestore)?.(r)}>
                  {r.paused ? '核对并恢复' : '修改任务'}
                </button>
              ) : null}
              <button type="button" className={btn} disabled={busy} onClick={() => setRemove(r.id)}>
                删除任务
              </button>
            </div>
          )}
        </section>
      ))}
      <p className="leading-5 text-text-secondary">
        仅操作发布时确认的设备。按住宅时区运行，服务停机或休眠期间错过的步骤不会补发。中途失败后当天停止，之前的步骤不会自动还原。
      </p>
    </div>
  )
}
