import { useEffect, useEffectEvent, useRef } from 'react'
import { homeTime } from './intent'
import type { Dashboard } from './client'
import type { Actions } from './AgentPanel'
import { sameFactAccess } from './dotFacts'
import { accessSignal } from '../../api/sessionBoundary'

// The ordinary dashboard tick tracks reminders, not a change from running
// to blocked. Wake an open chat near the next step. Never run the task here.
export function nextReceiptCheck(data: Dashboard, elapsed = 0) {
  const now = Date.parse(data.now) + elapsed
  if (!Number.isFinite(now) || !data.tools.enabled || !data.tools.dot || !data.tools.schedule) return
  const { date, minute } = homeTime(data, new Date(now))
  const seconds = now % 60000
  let delay = Infinity
  for (const r of data.routines ?? []) {
    if (r.paused || r.zone !== data.zone) continue
    if (r.status === 'blocked' && r.block?.retryBefore) {
      const left = Date.parse(r.block.retryBefore) - now
      if (left > 0) delay = Math.min(delay, left + 200)
      else if (Date.parse(data.now) < Date.parse(r.block.retryBefore)) return 0
    }
    if (r.repeat === 'once' && r.date && r.date < date) continue
    const tomorrow = (1440 - minute) * 60000 - seconds + 1000
    const weekend = [0, 6].includes(new Date(date + 'T00:00:00Z').getUTCDay())
    if (r.repeat !== 'once' || r.start > date) delay = Math.min(delay, tomorrow)
    if (r.start > date || (r.repeat === 'weekdays' && weekend) || (r.repeat === 'weekends' && !weekend)) continue
    const today = r.lastDate === date
    if (today && (r.status === 'missed' || r.status === 'blocked')) continue
    const next = r.actions[today ? r.completed : 0]
    if (!next) continue
    const delta = (next.minute - minute) * 60000 - seconds
    if (delta < -90000) continue
    delay = Math.min(delay, delta > 0 ? delta + 1500 : 4500)
  }
  return Number.isFinite(delay) ? delay : undefined
}

export function useRoutineRefresh({ data, client, accept }: Actions, active: boolean) {
  const seen = useRef({ data, time: performance.now() })
  const signal = accessSignal()
  const update = useEffectEvent((snapshot: Dashboard, next: Dashboard) => {
    if (data !== snapshot || !active || signal.aborted || next.revision < data.revision) return
    if (next.revision > data.revision || sameFactAccess(data, next)) accept(next)
  })
  useEffect(() => {
    if (seen.current.data !== data) seen.current = { data, time: performance.now() }
    if (!active || !data.routines?.length) return
    const started = seen.current.time
    let disposed = false,
      reading = false
    let timer: ReturnType<typeof setTimeout> | undefined
    async function refresh() {
      if (disposed || signal.aborted || reading || document.visibilityState === 'hidden') return
      reading = true
      try {
        const next = await client.dashboard()
        if (!disposed) update(data, next)
      } catch {
        // A failed read is not a receipt. The next regular tick or a
        // question can refresh it. Never retry or replay a command.
      } finally {
        reading = false
      }
    }
    function visible() {
      clearTimeout(timer)
      if (document.visibilityState === 'visible') void refresh()
    }
    const delay = nextReceiptCheck(data, performance.now() - started)
    if (delay !== undefined) timer = setTimeout(refresh, delay)
    document.addEventListener('visibilitychange', visible)
    return () => {
      disposed = true
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [data, active, client, signal])
}
