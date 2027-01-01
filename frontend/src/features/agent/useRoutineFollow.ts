import { useLayoutEffect, useRef, useState } from 'react'
import { accessSignal } from '../../api/sessionBoundary'
import type { AgentClient, AgentUser, Dashboard } from './client'
import type { ChatRoute, DotLine } from '../mascot/ChatModels'
import {
  followResult,
  measurementDevice,
  minutesUntil,
  readDotFact,
  sameFactAccess,
  type DeviceFocus,
  type FollowTarget,
} from './dotFacts'
import { homeTime } from './intent'
import { dialogueTurn, personalRequest } from './dotDialogue'

type Reader = Pick<AgentClient, 'dashboard'>
type FactReader = Reader & Pick<AgentClient, 'insights'>
type Pending = { target: FollowTarget; stop: () => void }
type Focus = { entry: DotLine; device: DeviceFocus }

// Only the exact line just appended by this window can carry a verified
// device. A transcript, copied model text or an earlier topic has no identity.
export function currentDeviceFocus(last?: DotLine, focus?: Focus) {
  return focus && focus.entry === last ? focus.device : undefined
}

// Insights checks the current user's access to this exact ID. Fetch the
// dashboard last so a delayed response cannot outlive a rename or revocation.
export async function readFactSnapshot(
  client: FactReader,
  data: Dashboard,
  request: Parameters<typeof readDotFact>[0],
  previous: DeviceFocus | undefined,
  stale: () => boolean,
) {
  if (stale()) return
  const target = measurementDevice(request, data, previous)
  const readings = target?.status === 'normal' ? (await client.insights(target.id)).readings : undefined
  if (stale()) return
  const fresh = await client.dashboard()
  if (stale()) return
  if (readings && (!sameFactAccess(data, fresh) || measurementDevice(request, fresh, previous)?.status !== 'normal'))
    return { fresh, readings: undefined }
  return { fresh, readings }
}

export const historicalFollow = '用户曾请求临时跟进回执，当前是否跟进以窗口为准。未更改任务。'
const oldFollow = '\n助手 本窗口正在跟进这次任务回执，未更改任务。'
export function followHistory(turn: string) {
  return turn.endsWith(oldFollow) ? turn.slice(0, -oldFollow.length) + '\n助手 ' + historicalFollow : turn
}

// Only a mounted Dot window owns this check. No journal entry, notification,
// background worker or task mutation. Queue the next read after the current one.
export function watchReceipt(
  client: Reader,
  base: Dashboard,
  target: FollowTarget,
  signal: AbortSignal,
  finish: (text?: string) => void,
  visible = () => document.visibilityState === 'visible',
) {
  let timer: ReturnType<typeof setTimeout>
  let stopped = false
  let errors = 0
  const stop = () => {
    stopped = true
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
  }
  const done = (text?: string) => {
    stop()
    finish(text)
  }
  const queue = (data?: Dashboard) => {
    let delay = 5000
    if (data) {
      const next = data.routines?.find((r) => r.id === target.id)
      const slot = next?.actions[next.lastDate === target.date ? next.completed : 0]?.minute
      const now = homeTime(data)
      if (slot !== undefined && minutesUntil(now, target.date, slot) > 1) delay = 60_000
    }
    timer = setTimeout(check, delay)
  }
  async function check() {
    if (stopped || signal.aborted) return
    if (!visible()) return queue()
    try {
      const data = await client.dashboard()
      if (stopped || signal.aborted) return
      if (!sameFactAccess(base, data)) return done()
      if (!visible()) return queue()
      const result = followResult(target, data)
      if (result) return done(result)
      errors = 0
      return queue(data)
    } catch (error) {
      if (stopped || signal.aborted) return
      if ([401, 403, 409].includes((error as { status?: number })?.status ?? 0)) return done()
      if (!visible()) return queue()
      if (++errors >= 3) return done('暂时无法核对回执，已停止窗口跟进。请稍后再查。')
    }
    queue()
  }
  signal.addEventListener('abort', stop, { once: true })
  if (!signal.aborted) queue(base)
  return stop
}

type Scope = {
  client: FactReader
  data: Dashboard
  route?: ChatRoute
  user: AgentUser
  accept: (data: Dashboard) => void
  last?: DotLine
  display: (text: string, clockAnswer?: boolean) => DotLine
}
export function useRoutineFollow({ client, data, route, user, accept, display, last }: Scope) {
  const [following, setFollowing] = useState(false)
  const watch = useRef<Pending | undefined>(undefined)
  const cancelled = useRef(0)
  const owner = useRef<{ key: string; focus?: Focus } | undefined>(undefined)
  const access = accessSignal()
  const receipt = user.role === 'admin' && data.tools.schedule ? route?.dot?.publishedRoutineId : undefined
  const key = JSON.stringify([
    user.id,
    user.householdId,
    user.accessRevision,
    user.role,
    user.timeZone,
    data.revision,
    data.zone,
    data.tools.enabled,
    data.tools.dot,
    data.tools.inventory,
    data.tools.schedule,
    data.tools.control,
    data.tools.physical,
    route?.session,
    route?.direct,
    route?.target?.provider,
    route?.target?.model,
    route?.target?.personal,
    receipt,
  ])
  function stop() {
    watch.current?.stop()
    watch.current = undefined
    setFollowing(false)
  }
  useLayoutEffect(() => {
    owner.current = { key }
    setFollowing(false)
    return () => {
      owner.current = undefined
      watch.current?.stop()
      watch.current = undefined
    }
  }, [key, access, client])

  async function read(request: Parameters<typeof readDotFact>[0], signal: AbortSignal, remember = true) {
    const active = owner.current
    const generation = cancelled.current
    const stale = () =>
      !active ||
      active.key !== key ||
      active !== owner.current ||
      access.aborted ||
      signal.aborted ||
      (request.kind === 'follow' && cancelled.current !== generation)
    if (stale()) return
    if (request.kind === 'tracking') {
      display(readDotFact(request, data, receipt, user.accessRevision, { following: !!watch.current }).text)
      return
    }
    const previous = currentDeviceFocus(last, active?.focus)
    const snapshot = await readFactSnapshot(client, data, request, previous, stale)
    if (!snapshot || stale()) return
    const { fresh, readings } = snapshot
    if (!sameFactAccess(data, fresh)) {
      stop()
      if (fresh.revision >= data.revision) accept(fresh)
      display('住宅时区或工具权限已变化，请重新核对后再查。')
      return
    }
    accept(fresh)
    const { text, follow, finished, focus, context } = readDotFact(request, fresh, receipt, user.accessRevision, {
      focus: previous,
      readings,
    })
    if (follow) {
      stop()
      watch.current = {
        target: follow,
        stop: watchReceipt(client, fresh, follow, access, (result) => {
          if (active !== owner.current || access.aborted) return
          stop()
          if (result) display(result)
        }),
      }
      setFollowing(true)
    } else if (
      finished &&
      watch.current?.target.id === finished.id &&
      watch.current.target.date === finished.date &&
      watch.current.target.step === finished.step
    ) {
      stop()
    }
    const entry = display(text, request.kind === 'clock')
    const device = focus ?? (request.kind === 'clock' ? previous : undefined)
    if (active) active.focus = device ? { entry, device } : undefined
    // Keep the turn understandable to dialogue without copying private readings into persisted history.
    const summary =
      request.kind === 'clock'
        ? text
        : follow
          ? historicalFollow
          : (route?.devices && context) || '只读核对设备状态或任务回执，没有执行新操作。实际状态请重新查询。'
    if (remember && !personalRequest(request.prompt)) route?.dot?.remember(dialogueTurn(request.prompt, summary))
  }
  // The stop button remains available while a replacement follow request is
  // awaiting its initial dashboard. Its delayed response must not re-arm us.
  function cancel() {
    cancelled.current++
    stop()
  }
  function focus() {
    return owner.current?.key === key ? currentDeviceFocus(last, owner.current.focus) : undefined
  }
  return { following, read, stop: cancel, focus }
}
