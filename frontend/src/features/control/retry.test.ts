import { describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../api/client.ts'
import { dispatchWithFreshRequestId, retryFailedCommand } from './retry.ts'

describe('回执丢失后重试', () => {
  it('核对到超时记录，即使数值相同也不能显示已确认或追加写入', async () => {
    const send = vi.fn().mockRejectedValue(new Error('断线'))
    const first = await dispatchWithFreshRequestId('a', 'on', '开关', true, send, () => 'one', 'v1')
    if (first.ok) throw Error('应为待核实')
    const check = await retryFailedCommand(first.failed, send, async () => [
      { itemId: 'a', capabilityKey: 'on', updatedAt: 'v1', source: 'timeout', value: true },
    ])
    expect(check).toMatchObject({ ok: false, failed: { unknown: true } })
    expect(send).toHaveBeenCalledOnce()
  })
  it('409 必须重新核对，不能走丢失回执的重传路径', async () => {
    const send = vi.fn().mockRejectedValue(new ApiError(409, 'CONFLICT', '设备处于启停保护中'))
    const result = await dispatchWithFreshRequestId('a', 'brightness', '亮度', 70, send, () => 'one', 'v1')
    expect(result).toMatchObject({ ok: false, failed: { conflict: true, unknown: false, message: '设备处于启停保护中' } })
    if (!result.ok) await retryFailedCommand(result.failed, send, async () => [])
    expect(send).toHaveBeenCalledOnce()
  })
  it('重传前核对当前读数，复用原请求号，防止二次执行', async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error('设备响应超时')).mockResolvedValueOnce({ status: 'ok' })
    const first = await dispatchWithFreshRequestId('lamp', 'on', '开关', true, send, () => 'req-old', 't1')
    expect(first.ok).toBe(false)
    if (first.ok) return
    expect(first.failed.unknown).toBe(true)
    const read = vi.fn().mockResolvedValue([{ capabilityKey: 'on', updatedAt: 't1', value: false }])
    const result = await retryFailedCommand(first.failed, send, read)
    expect(read).toHaveBeenCalledWith('lamp')
    expect(send).toHaveBeenLastCalledWith('lamp', { capabilityKey: 'on', value: true, requestId: 'req-old', expectedUpdatedAt: 't1' })
    expect(result).toMatchObject({ ok: true, requestId: 'req-old' })
  })
  it('家庭其他成员更新后不再次下发旧意图', async () => {
    const send = vi.fn().mockRejectedValueOnce(new ApiError(504, 'DEVICE_TIMEOUT', '设备超时'))
    const first = await dispatchWithFreshRequestId('lamp', 'on', '开关', true, send, () => 'req-old', 't1')
    if (first.ok) throw Error('应为待核实')
    const read = vi.fn().mockResolvedValue([{ capabilityKey: 'on', value: false, updatedAt: 't2' }])
    const result = await retryFailedCommand(first.failed, send, read)
    expect(result).toMatchObject({ ok: false, failed: { message: expect.stringContaining('已变化') } })
    expect(send).toHaveBeenCalledOnce()
  })
  it('已确认目标生效、明确拒绝、无有效快照及回读失败均不会补发', async () => {
    const send = vi.fn().mockRejectedValue(new ApiError(403, 'FORBIDDEN', '拒绝'))
    const first = await dispatchWithFreshRequestId('lamp', 'on', '开关', true, send, () => 'req-old', 't1')
    if (first.ok) throw Error('应被拒绝')
    const read = vi.fn().mockResolvedValue([{ capabilityKey: 'on', value: true, updatedAt: 't2' }])
    expect(first.failed.unknown).toBe(false)
    expect(await retryFailedCommand(first.failed, send, read)).toMatchObject({ ok: false })
    const unknown = { ...first.failed, unknown: true }
    expect(await retryFailedCommand(unknown, send, read)).toMatchObject({ ok: true })
    expect(await retryFailedCommand(unknown, send, async () => [])).toMatchObject({ ok: false })
    expect(await retryFailedCommand(unknown, send, async () => { throw Error('离线') })).toMatchObject({ ok: false })
    expect(send).toHaveBeenCalledOnce()
  })
})
