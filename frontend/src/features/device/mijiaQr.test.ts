import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  bindMijiaItem,
  createMijiaQRSession,
  getMijiaQRSession,
  type MijiaCloudDevice,
} from '../../api/client.ts'
import { filterMijiaDevices } from './mijiaQr.ts'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('filterMijiaDevices', () => {
  const sample: MijiaCloudDevice[] = [
    { deviceId: '1', name: '米家台灯 1S', model: 'yeelink.light.lamp4', ip: '192.168.4.2', online: true, isLight: true },
    { deviceId: '2', name: '蓝牙夜灯', model: 'yeelink.light.ble1', ip: '', online: true, isLight: true },
    { deviceId: '3', name: '扫地机', model: 'roborock.vacuum.a10', ip: '192.168.4.9', online: true, isLight: false },
  ]

  it('defaults to LAN lights and reports hidden count', () => {
    const res = filterMijiaDevices(sample, false)
    expect(res.visible.map((d) => d.deviceId)).toEqual(['1'])
    expect(res.hiddenCount).toBe(2)
    expect(res.fallbackAll).toBe(false)
  })

  it('shows all devices when toggle is enabled', () => {
    const res = filterMijiaDevices(sample, true)
    expect(res.visible.map((d) => d.deviceId)).toEqual(['1', '2', '3'])
    expect(res.hiddenCount).toBe(0)
  })

  it('falls back to all devices when no LAN light matches', () => {
    const nonLights = sample.slice(1)
    const res = filterMijiaDevices(nonLights, false)
    expect(res.visible.map((d) => d.deviceId)).toEqual(['2', '3'])
    expect(res.fallbackAll).toBe(true)
  })
})

describe('mijia QR API client', () => {
  it('calls QR session create, poll, and bind endpoints with CSRF header', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            sessionId: 's1',
            region: 'cn',
            status: 'pending',
            qrImageDataUrl: 'data:image/png;base64,AAAA',
            expiresAt: '2026-12-02T20:00:00Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            sessionId: 's1',
            region: 'cn',
            status: 'ready',
            expiresAt: '2026-12-02T20:00:00Z',
            devices: [{ deviceId: '123950296', name: '米家台灯 1S', model: 'yeelink.light.lamp4', ip: '192.168.4.2', online: true, isLight: true }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            binding: { model: 'yeelink.light.lamp4', deviceId: '123950296', ip: '192.168.4.2' },
            probe: { ok: true, message: '米家设备可用' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )

    const started = await createMijiaQRSession('cn')
    expect(started.sessionId).toBe('s1')
    expect(started.qrImageDataUrl).toContain('data:image/png;base64,')

    const polled = await getMijiaQRSession('s1')
    expect(polled.status).toBe('ready')
    expect(polled.devices).toHaveLength(1)

    const bound = await bindMijiaItem('item-1', { sessionId: 's1', deviceId: '123950296' })
    expect(bound.probe.ok).toBe(true)
    expect(bound.binding.deviceId).toBe('123950296')

    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/mijia/qr-sessions')
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/mijia/qr-sessions/s1')
    expect(fetchMock.mock.calls[2]?.[0]).toBe('/api/items/item-1/mijia/bind')
  })
})
