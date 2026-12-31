import { ApiError, listItemStates, type CapabilityState, type CommandInput } from '../../api/client.ts'
import { randomId } from '../../lib/randomId.ts'

export type FailedCommand = {
  itemId: string
  capabilityKey: string
  capabilityName: string
  value: unknown
  failedRequestId: string
  message: string
  unknown: boolean
  conflict?: boolean
  previousTimestamp?: string
  startedAt: number
}

type Attempt = { ok: true; requestId: string; verified?: boolean } | { ok: false; failed: FailedCommand }
type SendCommandFn = (itemId: string, payload: CommandInput) => Promise<unknown>

export async function dispatchWithFreshRequestId(
  itemId: string,
  capabilityKey: string,
  capabilityName: string,
  value: unknown,
  send: SendCommandFn,
  newRequestId: () => string = randomId,
  previousTimestamp?: string,
  startedAt = Date.now(),
): Promise<Attempt> {
  const requestId = newRequestId()
  try {
    await send(itemId, { capabilityKey, value, requestId, expectedUpdatedAt: previousTimestamp })
    return { ok: true, requestId }
  } catch (e) {
    const conflict = e instanceof ApiError && e.status === 409
    const unknown = !conflict && (!(e instanceof ApiError) || ['DEVICE_TIMEOUT', 'INTERNAL', 'BAD_RESPONSE'].includes(e.code))
    const cause = e instanceof Error ? e.message : '设备命令执行失败'
    return {
      ok: false,
      failed: {
        itemId, capabilityKey, capabilityName, value, failedRequestId: requestId, unknown, conflict, previousTimestamp, startedAt,
        message: unknown ? '结果待核实。' + cause : cause,
      },
    }
  }
}

/** 仅对不确定结果开放人工核对。确认回读未变且原意图仍有效时，重传也只能带原编号。 */
export async function retryFailedCommand(
  failed: FailedCommand,
  send: SendCommandFn,
  read: (itemId: string) => Promise<CapabilityState[]> = listItemStates,
): Promise<Attempt> {
  if (!failed.unknown || failed.conflict) return { ok: false, failed }
  const stop = (message: string, keep = false): Attempt => ({ ok: false, failed: { ...failed, message, unknown: keep } })
  let states: CapabilityState[]
  try {
    states = await read(failed.itemId)
  } catch {
    return stop('无法核实最新状态，未重发。请检查网络。', true)
  }
  const latest = states.find((state) => state.capabilityKey === failed.capabilityKey)
  if (!latest || latest.source === 'timeout' || latest.value == null || latest.value === 'unavailable') {
    return stop('没有可用读数，未重发。请重新读取。', true)
  }
  if (latest.value === failed.value) return { ok: true, requestId: failed.failedRequestId, verified: true }
  if (!failed.previousTimestamp || failed.previousTimestamp !== latest.updatedAt) {
    return stop('设备状态已变化，未重发。请核对后重新操作。')
  }
  if (Date.now() - failed.startedAt > 60_000) return stop('上次操作已过期，未重发。请核对后重新操作。')
  return dispatchWithFreshRequestId(
    failed.itemId, failed.capabilityKey, failed.capabilityName, failed.value, send,
    () => failed.failedRequestId, failed.previousTimestamp, failed.startedAt,
  )
}
