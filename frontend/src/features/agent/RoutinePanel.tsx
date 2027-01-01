import { useState } from 'react'
import { Clock3 } from 'lucide-react'
import { minuteText, type Routine } from './client'
import { repeatLabel } from './routines'
import DecisionActions from './DecisionActions'
import { blockedSummary } from './routineOutcome'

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
  reviewYield?: (r: Routine) => (() => void) | undefined
  onRefresh: () => void
}
function progress(r: Routine) {
  if (r.repeat === 'once') {
    if (r.status === 'missed') return { title: '已错过', ended: true }
    if (r.status === 'blocked') return { title: '已中止', ended: true }
    if (r.status === 'ok' && r.completed === r.actions.length) return { title: '已完成', ended: true }
    if (r.status === 'running') return { title: '执行中或结果待核对', ended: false }
    if (!r.paused && r.completed > 0) return { title: '进行中', ended: false }
  }
  return { title: r.paused ? '已暂停' : '已发布', ended: false }
}

// Replaying a one-off routine always needs a fresh date and a new review.
// A past partial run must never silently restart the steps that succeeded.
function Reschedule({ routine, busy, review }: { routine: Routine; busy: boolean; review: (r: Routine) => void }) {
  const [date, setDate] = useState<string>()
  if (date === undefined) {
    return (
      <button type="button" className={btn} disabled={busy} onClick={() => setDate('')}>
        另选日期
      </button>
    )
  }
  return (
    <div className="w-full space-y-2">
      <label className="block">
        按住宅时间重新安排全部 {routine.actions.length} 步
        <input
          type="date"
          required
          value={date}
          onChange={(e) => setDate(e.target.value)}
          className="mt-1 block min-h-9 w-full rounded border border-border-default bg-bg-app px-2"
          disabled={busy}
        />
      </label>
      {routine.completed > 0 && <p>新日期会从第一步开始，包含上次已执行的步骤。</p>}
      <div className="flex gap-2">
        <button type="button" className={btn} disabled={busy} onClick={() => setDate(undefined)}>
          取消
        </button>
        <button type="button" className={btn} disabled={busy || !date} onClick={() => review({ ...routine, date })}>
          核对新日期
        </button>
      </div>
    </div>
  )
}
const btn = 'min-h-8 rounded-md border border-border-default px-2 py-1 hover:bg-bg-subtle disabled:opacity-40'

export function RoutineList({ routines, busy, onPause, onDelete, onEdit, onRefresh, onRestore, reviewYield }: Props) {
  const [remove, setRemove] = useState<string>()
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
      {routines.map((r) => {
        const { title, ended } = progress(r)
        const retry = reviewYield?.(r)
        return (
          <section className="space-y-2 rounded-lg border border-border-default bg-bg-app p-3" key={r.id}>
            <div className="flex items-center justify-between">
              <span className="font-medium">{title}</span>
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
                    blocked: blockedSummary(r),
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
                {retry && (
                  <button type="button" className={btn} disabled={busy} onClick={retry}>
                    核对补执行
                  </button>
                )}
                {!r.paused && !ended && (
                  <button type="button" className={btn} disabled={busy} onClick={() => onPause(r)}>
                    暂停任务
                  </button>
                )}
                {r.repeat === 'once' && (ended || r.paused) && (onEdit || (r.paused && onRestore)) ? (
                  <Reschedule routine={r} busy={busy} review={(next) => (onEdit ?? onRestore)?.(next)} />
                ) : null}
                {!ended &&
                r.status !== 'running' &&
                (r.repeat !== 'once' || !r.completed) &&
                (onEdit || (r.paused && onRestore)) ? (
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
        )
      })}
      <p className="leading-5 text-text-secondary">
        仅操作发布时确认的设备。按住宅时区运行，服务停机或休眠期间错过的步骤不会补发。中途失败后当天停止，之前的步骤不会自动还原。
      </p>
    </div>
  )
}
