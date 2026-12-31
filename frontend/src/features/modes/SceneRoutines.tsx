import { useEffect, useRef, useState } from 'react'
import { Clock3 } from 'lucide-react'
import { useAssistantScope, type AssistantScope } from '../agent/AgentProvider'
import { type Routine, type RoutinePreview, type Tick, errorText } from '../agent/client'
import DecisionActions from '../agent/DecisionActions'
import { dashboardTick } from '../agent/polling'
import { RoutineList, RoutineSummary } from '../agent/RoutinePanel'
import { draftOf } from '../agent/routines'

export default function SceneRoutines() {
  const scope = useAssistantScope()
  if (!scope?.tick?.scheduled || scope.user.role !== 'admin') return null
  return <Published key={scope.tick.revision} client={scope.client} publish={scope.publish} tick={scope.tick} />
}

type Props = Pick<AssistantScope, 'client' | 'publish'> & { tick: Tick }

// This view owns no timer for device commands. It reads the publisher's jobs
// on entry, on the normal foreground poll and on explicit refresh.
function Published({ client, publish, tick }: Props) {
  const [tasks, setTasks] = useState<Routine[]>()
  const [review, setReview] = useState<RoutinePreview>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [reload, refresh] = useState(0)
  const revision = tick.revision
  const running = useRef(false)
  const submitted = useRef('')
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  useEffect(() => {
    if (busy || review) return
    const stop = new AbortController()
    void (async () => {
      try {
        const next = await client.routines(stop.signal)
        if (stop.signal.aborted) return
        if (next.revision !== revision) {
          setTasks(undefined)
          const latest = await client.tick()
          if (!stop.signal.aborted) publish(latest)
          return
        }
        setTasks(next.routines ?? [])
      } catch (e) {
        if (stop.signal.aborted) return
        setTasks(undefined)
        setError(errorText(e))
      }
    })()
    return () => stop.abort()
  }, [client, tick, revision, publish, reload, busy, review])

  useEffect(() => {
    if (!review) return
    const cancel = window.setTimeout(() => {
      setReview(undefined)
      setError('确认已过期，请重新核对任务。')
    }, 60000)
    return () => {
      window.clearTimeout(cancel)
      if (submitted.current !== review.token) void client.cancel(revision, review.token).catch(() => {})
    }
  }, [client, revision, review])

  async function change(job: () => Promise<void>) {
    if (running.current) return
    setError('')
    setBusy(true)
    running.current = true
    try {
      await job()
    } catch (e) {
      if (alive.current) {
        setReview(undefined)
        setError(errorText(e) + ' 请先核对最新结果。')
      }
    } finally {
      running.current = false
      if (alive.current) setBusy(false)
    }
  }

  const manage = (op: 'pause' | 'remove', r: Routine) =>
    void change(async () => {
      publish(dashboardTick(await client.manageRoutine(revision, op, r.id)))
    })
  const restore = (r: Routine) =>
    void change(async () => {
      const p = await client.planRoutine(revision, draftOf(r), r.id)
      if (alive.current) setReview(p)
      else await client.cancel(revision, p.token)
    })
  const confirm = (p: RoutinePreview) =>
    void change(async () => {
      submitted.current = p.token
      publish(
        dashboardTick(
          await client.publishRoutine(revision, draftOf(p.routine), p.token, p.routine.id, !!p.routine.physical),
        ),
      )
      setReview(undefined)
    })
  return (
    <section
      data-dot-routines=""
      aria-label="我的 Dot 定时任务"
      className="mb-4 space-y-2 rounded-xl border border-accent-border bg-accent-soft p-2.5 text-xs"
    >
      <h3 className="flex items-center gap-1.5 font-semibold text-text-primary">
        <Clock3 size={15} />
        我的 Dot 定时任务
      </h3>
      {error && (
        <p role="alert" className="break-words text-status-danger">
          {error}
        </p>
      )}
      {review ? (
        <div className="space-y-2 rounded-lg border border-border-default bg-bg-surface p-2">
          <p>确认后将恢复自动执行，请核对时间和设备。</p>
          <RoutineSummary routine={review.routine} />
          <DecisionActions
            confirm={review.routine.physical ? '授权真机并恢复' : '确认恢复'}
            danger={review.routine.physical}
            busy={busy}
            onConfirm={() => confirm(review)}
            onReject={() => setReview(undefined)}
          />
        </div>
      ) : tasks ? (
        <>
          <p className="text-text-secondary">仅自己可见。更改步骤请打开「Dot → 定时任务」。</p>
          <RoutineList
            routines={tasks}
            busy={busy}
            onRefresh={() => {
              setError('')
              refresh((n) => n + 1)
            }}
            onPause={(r) => manage('pause', r)}
            onDelete={(r) => manage('remove', r)}
            onRestore={restore}
          />
        </>
      ) : error ? (
        <button
          type="button"
          className="min-h-8 underline"
          onClick={() => {
            setError('')
            refresh((n) => n + 1)
          }}
        >
          重新读取
        </button>
      ) : (
        <p role="status">正在读取任务…</p>
      )}
    </section>
  )
}
