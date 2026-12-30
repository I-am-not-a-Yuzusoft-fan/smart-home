import { create } from 'zustand'
import type { CapabilityState, Run, RunStatus, RunStepStatus } from '../api/client.ts'

/** 一条设备状态。字段名与 04-详细设计说明书 §3.2 的封套一致。 */
export type LiveState = {
  itemId: string
  capabilityKey: string
  value: unknown
  source: string
  ts: string
}

/** WS 推来的单步执行状态更新。 */
export type LiveRunStep = {
  runId: string
  nodeId: string
  path: string
  alias?: string
  status: RunStepStatus
  error?: string
  note?: string
  runStatus?: RunStatus
  startedAt?: string
  finishedAt?: string
}

type LiveStore = {
  lastChange?: LiveState
  states: Record<string, LiveState>
  runSteps: Record<string, Record<string, LiveRunStep>>
  runStatuses: Record<string, RunStatus>
  latestRunId: string | null
  connected: boolean
  lastSeq: number | null
  reconcileItemStates: (itemId: string, readings: CapabilityState[]) => void
  applyEnvelope: (envelope: { seq: number; type: string; payload: unknown }) => void
  seedRun: (run: Run) => void
  setConnected: (connected: boolean) => void
  reset: () => void
}

const keyOf = (itemId: string, capabilityKey: string) => `${itemId}:${capabilityKey}`

// HTTP 回读与 WS 可交错到达。Date.parse 只保留毫秒，继续比较亚毫秒部分，原文用于下次条件写入。
function newest(previous: LiveState | undefined, incoming: LiveState) {
  if (!previous || previous.ts === incoming.ts) return incoming
  const delta = Date.parse(previous.ts) - Date.parse(incoming.ts)
  const tail = (ts: string) => (ts.match(/\.(\d+)/)?.[1] ?? '').padEnd(9, '0').slice(3)
  return delta > 0 || (delta === 0 && tail(previous.ts) > tail(incoming.ts)) ? previous : incoming
}

// 浏览器会把握手阶段的 401 与普通网络中断都表现为异常关闭。
// 由当前工作台复核身份，避免对已过期的会话持续建立新连接。
let verifyAccess: (() => Promise<boolean>) | undefined
export function guardLiveReconnect(verify: () => Promise<boolean>) {
  verifyAccess = verify
  return () => { if (verifyAccess === verify) verifyAccess = undefined }
}

export const useLiveStore = create<LiveStore>((set, get) => ({
  states: {},
  runSteps: {},
  runStatuses: {},
  latestRunId: null,
  connected: false,
  lastSeq: null,
  setConnected: (connected) => set({ connected }),
  reset: () => set({ connected: false, states: {}, lastChange: undefined, runSteps: {}, runStatuses: {}, latestRunId: null, lastSeq: null }),
  reconcileItemStates: (itemId, readings) => set((store) => {
    const states = { ...store.states }
    for (const row of readings) {
      if (row.itemId !== itemId || !row.updatedAt) continue
      const key = keyOf(itemId, row.capabilityKey)
      states[key] = newest(states[key], {
        itemId, capabilityKey: row.capabilityKey, value: row.value, source: row.source, ts: row.updatedAt,
      })
    }
    return { states }
  }),
  seedRun: (run) =>
    set((store) => {
      const existing = store.runSteps[run.id] ?? {}
      const merged: Record<string, LiveRunStep> = { ...existing }
      const runTerminal = run.status !== 'running'
      for (const st of run.steps) {
        const cur = merged[st.nodeId]
        const stepTerminal = st.status === 'ok' || st.status === 'failed' || st.status === 'skipped'
        // 服务端已进入终态或单步已进入终态时，以服务端权威记录为准，覆盖可能陈旧的 running 状态。
        if (!cur || cur.status === 'pending' || stepTerminal || runTerminal) {
          merged[st.nodeId] = { ...st, runStatus: run.status }
        }
      }
      return {
        latestRunId: run.id,
        runStatuses: { ...store.runStatuses, [run.id]: run.status },
        runSteps: { ...store.runSteps, [run.id]: merged },
      }
    }),
  applyEnvelope: (envelope) => {
    const { lastSeq } = get()
    // 服务端在同一连接内按实际可见帧编号，周期性完整快照也在这条序列中。
    if (lastSeq !== null && envelope.seq <= lastSeq) return
    if (envelope.type === 'snapshot') {
      const payload = envelope.payload as { states?: LiveState[] }
      const states = payload.states ?? []
      set((store) => ({
        lastSeq: envelope.seq,
        lastChange: undefined,
        states: Object.fromEntries(states.map((s) => {
          const key = keyOf(s.itemId, s.capabilityKey)
          return [key, newest(store.states[key], s)]
        })),
      }))
      return
    }
    if (envelope.type !== 'state' && envelope.type !== 'run_step') return
    // 跳号：漏了消息，丢弃全部本地缓存，交给调用方重连拿新快照与回拉执行详情（§6.3 第 3 条）。
    if (lastSeq !== null && envelope.seq > lastSeq + 1) {
      set({ states: {}, lastChange: undefined, runSteps: {}, runStatuses: {}, latestRunId: null, lastSeq: null })
      return
    }
    if (envelope.type === 'state') {
      const state = envelope.payload as LiveState
      const key = keyOf(state.itemId, state.capabilityKey)
      if (newest(get().states[key], state) !== state) {
        set({ lastSeq: envelope.seq })
        return
      }
      set((store) => ({
        lastSeq: envelope.seq,
        lastChange: state,
        states: { ...store.states, [key]: state },
      }))
      return
    }
    const step = envelope.payload as LiveRunStep
    set((store) => ({
      lastSeq: envelope.seq,
      latestRunId: step.runId,
      runStatuses: step.runStatus
        ? { ...store.runStatuses, [step.runId]: step.runStatus }
        : store.runStatuses,
      runSteps: {
        ...store.runSteps,
        [step.runId]: {
          ...(store.runSteps[step.runId] ?? {}),
          [step.nodeId]: step,
        },
      },
    }))
  },
}))

/** 取某个设备某项能力的最新值；没有就走调用方的兜底。 */
export function useLiveValue(itemId: string | null | undefined, capabilityKey: string): unknown {
  return useLiveStore((store) => (itemId ? store.states[keyOf(itemId, capabilityKey)]?.value : undefined))
}

/** 只有收到完整快照后，工作台才进入可控状态。断线保留只读参考，退出即清空。 */
export function connectLiveState(
  onGap: () => void,
  onSynced?: () => void,
  onAccessChanged?: () => void,
) {
  let active: WebSocket | undefined
  let timer: number | undefined
  let stopped = false
  let retries = 0

  const stop = () => {
    if (stopped) return
    stopped = true
    window.clearTimeout(timer)
    active?.close()
    active = undefined
    useLiveStore.getState().reset()
  }
  const revoke = () => {
    stop()
    onAccessChanged?.()
  }
  const reconnect = () => {
    if (stopped) return
    window.clearTimeout(timer)
    useLiveStore.setState({ connected: false, lastSeq: null })
    const delay = Math.min(20_000, 1000 * 2 ** retries++) * (0.8 + Math.random() * 0.4)
    timer = window.setTimeout(() => {
      if (stopped) return
      if (!verifyAccess) { connect(); return }
      void verifyAccess().then((unchanged) => { if (unchanged) connect() })
    }, delay)
  }
  function connect() {
    if (stopped) return
    useLiveStore.setState({ connected: false, lastSeq: null })
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    let socket: WebSocket
    try {
      socket = active = new WebSocket(`${protocol}//${window.location.host}/ws/state`)
    } catch {
      reconnect()
      return
    }
    const lost = () => {
      if (stopped || active !== socket) return
      active = undefined
      useLiveStore.getState().reset()
      onGap()
      socket.close()
      reconnect()
    }
    timer = window.setTimeout(lost, 15_000)
    socket.onmessage = (event) => {
      if (stopped || active !== socket) return
      let envelope: { seq: number; type: string; payload: unknown }
      try {
        envelope = JSON.parse(event.data)
      } catch {
        lost()
        return
      }
      if (envelope?.type === 'access_changed') {
        revoke()
        return
      }
      if (!envelope || !Number.isSafeInteger(envelope.seq) || !envelope.payload || typeof envelope.payload !== 'object') {
        lost()
        return
      }
      const { lastSeq } = useLiveStore.getState()
      if (lastSeq !== null && envelope.seq <= lastSeq) return
      if (envelope.type === 'snapshot') {
        if (!('states' in envelope.payload) || !Array.isArray(envelope.payload.states) ||
            !envelope.payload.states.every((st) => st && typeof st.itemId === 'string' && typeof st.capabilityKey === 'string')) {
          lost()
          return
        }
        window.clearTimeout(timer)
        retries = 0
        useLiveStore.getState().applyEnvelope(envelope)
        useLiveStore.setState({ connected: true })
        onSynced?.()
        return
      }
      if (envelope.type !== 'state' && envelope.type !== 'run_step') return
      if (lastSeq === null || envelope.seq > lastSeq + 1) {
        lost()
        return
      }
      useLiveStore.getState().applyEnvelope(envelope)
    }
    socket.onclose = (event) => {
      if (stopped || active !== socket) return
      active = undefined
      if (event.code === 4401 || event.code === 4403 || event.code === 1008) {
        revoke()
        return
      }
      reconnect()
    }
  }

  connect()
  return stop
}
