import { describe, expect, it, vi } from 'vitest'
import { dispatchWithFreshRequestId, retryFailedCommand } from './retry.ts'

describe('command quick-retry helper', () => {
  it('records failed command metadata when dispatch fails or times out', async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error('设备响应超时'))

    const result = await dispatchWithFreshRequestId(
      'lamp-1',
      'on',
      '开关',
      true,
      send,
      () => 'req-1',
    )

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.failed).toEqual({
        itemId: 'lamp-1',
        capabilityKey: 'on',
        capabilityName: '开关',
        value: true,
        failedRequestId: 'req-1',
        message: '设备响应超时',
      })
    }
    expect(send).toHaveBeenCalledWith('lamp-1', {
      capabilityKey: 'on',
      value: true,
      requestId: 'req-1',
    })
  })

  it('issues a brand-new requestId on retry to bypass backend idempotency replay', async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error('模拟设备离线'))
      .mockResolvedValueOnce({ status: 'ok' })

    const ids = ['req-old', 'req-old', 'req-fresh']
    let idx = 0
    const nextId = () => ids[idx++] ?? 'req-fallback'

    const first = await dispatchWithFreshRequestId('ac-1', 'target_temp', '目标温度', 25, send, nextId)
    expect(first.ok).toBe(false)
    if (first.ok) return

    const retried = await retryFailedCommand(first.failed, send, nextId)
    expect(retried.ok).toBe(true)
    if (retried.ok) {
      expect(retried.requestId).toBe('req-fresh')
      expect(retried.requestId).not.toBe(first.failed.failedRequestId)
    }
    expect(send).toHaveBeenNthCalledWith(2, 'ac-1', {
      capabilityKey: 'target_temp',
      value: 25,
      requestId: 'req-fresh',
    })
  })
})
