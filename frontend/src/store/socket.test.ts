import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { connectLiveState, useLiveStore } from './liveState.ts'

class Socket {
  static latest: Socket
  onmessage?: (event: {data: string}) => void
  onclose?: (event: {code: number}) => void
  onopen?: () => void
  constructor() { Socket.latest = this }
  receive(seq: number, type = 'snapshot') {
    const state = { itemId: 'light', capabilityKey: 'on', value: true, source: 'device', ts: '2026-12-12T00:00:00Z' }
    this.onmessage?.({ data: JSON.stringify({ seq, type, payload: type === 'snapshot' ? { states: [state] } : state }) })
  }
  close(code = 1000) { this.onclose?.({ code }) }
}

describe('实时同步生命周期', () => {
  let disconnect: () => void
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', Socket)
    vi.stubGlobal('window', {
      location: { protocol: 'https:', host: 'example.test' },
      setTimeout, clearTimeout, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    })
    useLiveStore.getState().reset()
  })
  afterEach(() => {
    disconnect?.()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('等待完整快照后才允许控制；退出后忽略旧家庭的晚到事件', () => {
    disconnect = connectLiveState(vi.fn())
    const old = Socket.latest
    old.onopen?.()
    expect(useLiveStore.getState().connected).toBe(false)
    old.receive(10)
    expect(useLiveStore.getState().connected).toBe(true)
    disconnect()
    old.receive(11, 'state')
    expect(useLiveStore.getState().states).toEqual({})
    expect(useLiveStore.getState().connected).toBe(false)
  })

  it('发生真实丢包时停止控制，重连后只显示新连接的快照', () => {
    const gap = vi.fn()
    disconnect = connectLiveState(gap)
    const old = Socket.latest
    old.receive(10)
    old.receive(12, 'state')
    expect(gap).toHaveBeenCalledOnce()
    expect(useLiveStore.getState().states).toEqual({})
    vi.advanceTimersByTime(4000)
    const fresh = Socket.latest
    expect(fresh).not.toBe(old)
    fresh.receive(1)
    old.receive(50)
    expect(useLiveStore.getState().lastSeq).toBe(1)
  })

  it('服务端撤回访问时清空设备和场景，停止使用当前会话重连', () => {
    const revoke = vi.fn()
    disconnect = connectLiveState(vi.fn(), undefined, revoke)
    const old = Socket.latest
    old.receive(10)
    old.close(4403)
    expect(useLiveStore.getState().states).toEqual({})
    expect(revoke).toHaveBeenCalledOnce()
    vi.advanceTimersByTime(60000)
    expect(Socket.latest).toBe(old)
  })
})
