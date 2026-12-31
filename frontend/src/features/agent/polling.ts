import type { Dashboard, Tick } from './client.ts'
import { dueCount } from './client.ts'

// A slower dashboard or poll must not replace a newly observed revocation.
export function newestTick(current: Tick | undefined, next: Tick): Tick {
  return current && current.revision > next.revision ? current : next
}

export function dashboardSync(data?: Dashboard, tick?: Tick, attempted?: Tick) {
  if (!data || !tick || tick.revision < data.revision) return 'keep'
  if (tick.revision > data.revision) return 'invalidate'
  // A fresh response object marks the next actual poll. Completing or failing
  // a request only changes the panel's busy state, never its poll identity.
  if (tick === attempted || tick.due === dueCount(data)) return 'keep'
  return 'refresh'
}
