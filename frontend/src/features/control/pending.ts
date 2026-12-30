import { create } from 'zustand'
import { listItemStates } from '../../api/client.ts'
import { accessSignal } from '../../api/sessionBoundary.ts'
import { useLiveStore } from '../../store/liveState.ts'
import type { FailedCommand } from './retry.ts'

type Pending = { label: string; startedAt: number }
type Conflict = Pick<FailedCommand, 'capabilityKey' | 'value' | 'message'> & {
  verified: boolean
  dismiss: () => void
}
type Commands = { byItem: Record<string, Pending>; conflicts: Record<string, Conflict> }
export const usePendingCommands = create<Commands>(() => ({ byItem: {}, conflicts: {} }))

/** 设备被保护或版本冲突时，换到另一入口也需先核对。登出即清除，不写入浏览器存储。 */
export async function reviewConflict(id: string, failed: Pick<Conflict, 'capabilityKey' | 'message' | 'value'>, signal: AbortSignal) {
  const { capabilityKey, message, value } = failed
  const verified = await checkDeviceReading(id, capabilityKey, signal)
  if (signal.aborted) return
  const dismiss = () => {
    signal.removeEventListener('abort', dismiss)
    const conflicts = { ...usePendingCommands.getState().conflicts }
    if (conflicts[id]?.dismiss !== dismiss) return
    delete conflicts[id]
    usePendingCommands.setState({ conflicts })
  }
  usePendingCommands.getState().conflicts[id]?.dismiss()
  signal.addEventListener('abort', dismiss, { once: true })
  const conflict = { capabilityKey, message, value, verified, dismiss }
  usePendingCommands.setState(({ conflicts }) => ({ conflicts: { ...conflicts, [id]: conflict } }))
}

/** 冲突或成功回执后，用条件写入所需的原始版本刷新所有入口，不重新发送命令。 */
export async function checkDeviceReading(id: string, key: string, signal: AbortSignal) {
  if (signal.aborted) return false
  try {
    const states = await listItemStates(id)
    if (signal.aborted) return false
    useLiveStore.getState().reconcileItemStates(id, states)
    return states.some((state) =>
      state.itemId === id && state.capabilityKey === key && Number.isFinite(Date.parse(state.updatedAt)) &&
      state.source !== 'timeout' && state.value != null && state.value !== 'unavailable')
  } catch {
    return false
  }
}

/** 列表和详情按设备互斥。只接受当前操作，不缓存后续点击。 */
export async function withDeviceCommand<T>(
  id: string, label: string, run: (signal: AbortSignal) => Promise<T>, reviewing?: Conflict,
) {
  const state = usePendingCommands.getState()
  if (state.byItem[id] || state.conflicts[id] !== reviewing) return
  const signal = accessSignal()
  const pending = { label, startedAt: Date.now() }
  const release = () => {
    if (usePendingCommands.getState().byItem[id] !== pending) return
    const byItem = { ...usePendingCommands.getState().byItem }
    delete byItem[id]
    usePendingCommands.setState({ byItem })
  }
  signal.addEventListener('abort', release, { once: true })
  usePendingCommands.setState(({ byItem }) => ({ byItem: { ...byItem, [id]: pending } }))
  try {
    return await run(signal)
  } finally {
    signal.removeEventListener('abort', release)
    release()
  }
}
