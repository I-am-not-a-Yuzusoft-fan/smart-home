import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fetchApi, startPlanSession } from '../../api/planSession'
import { useLiveStore } from '../../store/liveState'
import type { AssistantScope } from './AgentProvider'
import { editorSession, type CanvasEdit } from './editorActions'

const reading = { itemId: 'lamp', capabilityKey: 'on', value: false, ts: '2026-05-01T12:00:00Z', source: 'device' }
const command: CanvasEdit = { op: 'control', item: 1, capability: 'on', value: true }
const remove: CanvasEdit = { op: 'deleteWall', wall: 1 }
const scope = {
  user: { role: 'admin', id: 'admin', householdId: 'home', accessRevision: 'access' },
  canEdit: true,
  version: 1,
  onApplied: vi.fn(),
  items: [{ id: 'lamp', kind: 'device', name: '小灯', typeKey: 'light', wallId: 'wall' }],
  types: [{ key: 'light', capabilities: [{ key: 'on', name: '电源', writable: true, type: 'bool' }] }],
  plan: {
    walls: [{ id: 'wall', ax: 0, ay: 0, bx: 400, by: 0 }],
    openings: [{ wallId: 'wall', kind: 'door' }],
    rooms: [],
  },
} as unknown as AssistantScope

let end: () => void
let revision: string
const http = vi.fn(
  async (_url: string, _init: RequestInit) => new Response('{}', { headers: { 'X-Plan-Revision': revision } }),
)
beforeEach(async () => {
  revision = 'rev-1'
  vi.stubGlobal('fetch', http)
  end = startPlanSession(vi.fn(), vi.fn())
  await fetchApi('/api/plan', {})
  http.mockClear()
  useLiveStore.setState({ connected: true, states: { 'lamp:on': reading } })
})
afterEach(() => {
  end()
  useLiveStore.getState().reset()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
async function propose(edit: CanvasEdit, signal = new AbortController().signal) {
  const result = await editorSession(scope, signal, true).edit(edit, '处理此对象')
  if (typeof result === 'string') throw Error('unexpected write')
  return result
}
it('列出级联影响，只提交一次确认过的删除，绑定原始版本', async () => {
  const r = await propose(remove)
  expect(r.details).toMatch(/1 处门窗.*小灯/)
  expect(http).not.toHaveBeenCalled()
  const sent = r.apply()
  await expect(r.apply()).rejects.toThrow(/已处理/)
  await sent
  expect(http).toHaveBeenCalledTimes(1)
  const [url, init] = http.mock.calls[0]
  expect(url).toBe('/api/walls/wall')
  expect(init.method).toBe('DELETE')
  expect(new Headers(init.headers).get('X-Agent-Confirm')).toBe('rev-1')
})
it('已确认的设备请求绑定设备、目标状态和上一次读数', async () => {
  const r = await propose(command)
  expect(r.details).toMatch(/小灯.*关 → 开/)
  expect(http).not.toHaveBeenCalled()
  http.mockImplementationOnce(async (_url, init) => new Response(JSON.stringify({
    status: 'ok', verified: 'simulator', requestId: JSON.parse(String(init.body)).requestId, value: true,
  })))
  await expect(r.apply()).resolves.toMatch(/已执行.*仿真.*关 → 开/)
  await expect(r.apply()).rejects.toThrow(/已处理/)
  expect(http).toHaveBeenCalledTimes(1)
  const [url, init] = http.mock.calls[0]
  expect(url).toBe('/api/items/lamp/commands')
  expect(new Headers(init.headers).get('X-Confirm-Device')).toBe('lamp')
  expect(new Headers(init.headers).get('X-Agent-Home')).toBe('home')
  expect(new Headers(init.headers).get('X-Agent-User')).toBe('admin')
  expect(JSON.parse(String(init.body))).toMatchObject({
    capabilityKey: 'on',
    value: true,
    expectedUpdatedAt: reading.ts,
  })
})
it.each(['断线', '状态变化', '权限结束', '过期', '换页', '并发写入'])(
  '确认前出现%s时不再控制或删除',
  async (reason) => {
    const stop = new AbortController()
    const r = await propose(['换页', '并发写入'].includes(reason) ? remove : command, stop.signal)
    switch (reason) {
      case '断线':
        useLiveStore.setState({ connected: false })
        break
      case '状态变化':
        useLiveStore.setState({ states: { 'lamp:on': { ...reading, value: true } } })
        break
      case '权限结束':
        stop.abort()
        break
      case '过期':
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61000)
        break
      case '换页':
        end()
        break
      case '并发写入':
        revision = 'rev-2'
        await fetchApi('/api/plan', {})
        http.mockClear()
        break
    }
    await expect(r.apply()).rejects.toThrow()
    expect(http).not.toHaveBeenCalled()
  },
)
it('拒绝能力不符、伪造物品序号和无编辑权限的请求', async () => {
  await expect(propose({ ...command, value: '1' })).rejects.toThrow()
  await expect(propose({ ...command, capability: 'temperature' })).rejects.toThrow()
  await expect(propose({ ...command, item: 2 })).rejects.toThrow()
  await expect(editorSession(scope, new AbortController().signal, false).edit(remove, '删除')).rejects.toThrow()
  expect(http).not.toHaveBeenCalled()
})
it.each([{ value: false }, { verified: undefined }, { requestId: 'old' }, { status: 'failed' }])(
  '回执不匹配时不能宣称完成，也不能自动重试 %o',
  async (override) => {
    const r = await propose(command)
    http.mockImplementationOnce(async (_url, init) => new Response(JSON.stringify({
      status: 'ok', verified: 'device', requestId: JSON.parse(String(init.body)).requestId, value: true, ...override,
    })))
    await expect(r.apply()).rejects.toThrow(/核实/)
    await expect(r.apply()).rejects.toThrow(/已处理/)
    expect(http).toHaveBeenCalledTimes(1)
  },
)
