import { randomId } from '../../lib/randomId.ts'
export type FailedCommand = {
  itemId: string
  capabilityKey: string
  capabilityName: string
  value: unknown
  failedRequestId: string
  message: string
}

export type SendCommandFn = (
  itemId: string,
  payload: { capabilityKey: string; value: unknown; requestId: string },
) => Promise<unknown>

/**
 * 下发单条设备能力命令，并在失败或超时时记录可供一键重试的上下文与失败 requestId。
 */
export async function dispatchWithFreshRequestId(
  itemId: string,
  capabilityKey: string,
  capabilityName: string,
  value: unknown,
  send: SendCommandFn,
  newRequestId: () => string = randomId,
): Promise<{ ok: true; requestId: string } | { ok: false; failed: FailedCommand }> {
  const requestId = newRequestId()
  try {
    await send(itemId, { capabilityKey, value, requestId })
    return { ok: true, requestId }
  } catch (e) {
    const message = e instanceof Error ? e.message : '设备命令执行失败'
    return {
      ok: false,
      failed: {
        itemId,
        capabilityKey,
        capabilityName,
        value,
        failedRequestId: requestId,
        message,
      },
    }
  }
}

/**
 * 针对最近一次失败的命令使用全新 requestId 重新下发，绕过后端基于 requestId 的幂等重放。
 */
export async function retryFailedCommand(
  failed: FailedCommand,
  send: SendCommandFn,
  newRequestId: () => string = randomId,
): Promise<{ ok: true; requestId: string } | { ok: false; failed: FailedCommand }> {
  let freshId = newRequestId()
  for (let i = 0; i < 5 && freshId === failed.failedRequestId; i += 1) {
    freshId = newRequestId()
  }
  if (freshId === failed.failedRequestId) {
    freshId = `${failed.failedRequestId}-retry`
  }
  return dispatchWithFreshRequestId(
    failed.itemId,
    failed.capabilityKey,
    failed.capabilityName,
    failed.value,
    send,
    () => freshId,
  )
}
