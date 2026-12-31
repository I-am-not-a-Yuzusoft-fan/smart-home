import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type ButlerParseResult } from '../../api/client'
import { fetchApi, startPlanSession } from '../../api/planSession'
import type { AssistantScope } from './AgentProvider'
import { clientFeedback, editorTurn } from './editorTurn'

const reply = (s: string, edit?: ButlerParseResult['edit']) =>
  ({ status: 'answer', source: 'deepseek', reply: s, actions: [], edit }) as unknown as ButlerParseResult
const scene = {
  user: { role: 'admin', id: 'a', householdId: 'h', accessRevision: 'a1' },
  canEdit: true,
  version: 1,
  onApplied: vi.fn(),
  openMijiaBinding: vi.fn(),
  items: [
    { id: 'p', name: '空气净化器', typeKey: 'purifier', kind: 'device', rotation: 0 },
    { id: 't', name: '餐桌', typeKey: 'table', kind: 'furniture', rotation: 0 },
  ],
  types: [
    { key: 'purifier', name: '净化器' },
    { key: 'table', name: '桌子' },
    { key: 'bed', name: '床' },
  ],
  plan: { walls: [], openings: [], rooms: [{ hash: 'study', name: '书房' }] },
} as unknown as AssistantScope
const opts = (text: string) => ({
  text,
  scope: scene,
  history: [],
  session: 'one',
  signal: new AbortController().signal,
  remember: vi.fn(),
  propose: vi.fn(),
  saving: vi.fn(),
  send: vi.fn<Parameters<typeof editorTurn>[0]['send']>(),
})
let end: () => void
const http = vi.fn(async () => new Response('{}', { headers: { 'X-Plan-Revision': 'r1' } }))
beforeEach(async () => {
  vi.stubGlobal('fetch', http)
  end = startPlanSession(vi.fn(), vi.fn())
  await fetchApi('/api/plan', {})
  vi.clearAllMocks()
})
afterEach(() => {
  end()
  vi.unstubAllGlobals()
})

describe('单次工具调用与失败后的只读解释', () => {
  it('记录对象，将工具的空间拒绝交回模型，避免丢掉上下文', async () => {
    const o = opts('把空气净化器移到书房')
    const reason = '这个位置与书桌重叠。'
    const message = reply('净化器放在那里会和书桌重叠。要我看看靠门的位置吗？')
    o.send.mockResolvedValueOnce(reply('', { op: 'moveItem', item: 1, roomIndex: 1 })).mockResolvedValueOnce(message)
    http.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code: 'PLACEMENT', message: reason } }), {
        status: 422,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    await expect(editorTurn(o)).resolves.toEqual({ answer: message })
    expect(o.remember).toHaveBeenCalledWith(expect.objectContaining({ id: 'p' }))
    expect(o.send).toHaveBeenCalledTimes(2)
    expect(o.send).toHaveBeenLastCalledWith({
      focusItem: 1,
      toolFeedback: reason,
      placementContext: expect.objectContaining({ phase: 'blocked', roomIndex: 1 }),
    })
    expect(http).toHaveBeenCalledTimes(1)
  })
  it('解释时模型提出新操作或返回异常，均不执行第二个工具', async () => {
    for (const response of [
      reply('已删除', { op: 'deleteItem', item: 1 }),
      { ...reply('已打开'), actions: [{}] },
      new Error('unavailable'),
    ]) {
      const o = opts('把空气净化器移到书房')
      o.send.mockRejectedValueOnce(new ApiError(422, 'INVALID', '目标空间不足。'))
      if (response instanceof Error) o.send.mockRejectedValueOnce(response)
      else o.send.mockResolvedValueOnce(response as ButlerParseResult)
      await expect(editorTurn(o)).resolves.toMatchObject({ notice: expect.stringContaining('目标空间不足') })
      expect(o.send).toHaveBeenCalledTimes(2)
    }
    expect(http).not.toHaveBeenCalled()
  })
  it('写入后回执丢失时仅读回，不重试、不宣称未执行', async () => {
    const o = opts('放张床到书房')
    o.send.mockResolvedValue(reply('', { op: 'addItem', typeKey: 'bed', name: '书房床', roomIndex: 1 }))
    http.mockRejectedValueOnce(new TypeError('connection interrupted'))
    await expect(editorTurn(o)).rejects.toThrow(/回执丢失/)
    expect(o.send).toHaveBeenCalledTimes(1)
    expect(scene.onApplied).toHaveBeenCalledOnce()
    expect(http).toHaveBeenCalledTimes(1)
  })
  it('绑定卡只请求人工交接，不静默创建或替代成模拟设备', async () => {
    const o = opts('帮我把米家智能设备拖到画布上')
    o.send.mockResolvedValue(reply('已经放好', { op: 'addItem', typeKey: 'sensor_th' }))
    await expect(editorTurn(o)).resolves.toMatchObject({ binding: { title: '米家智能设备' } })
    expect(scene.openMijiaBinding).not.toHaveBeenCalled()
    expect(o.saving).not.toHaveBeenCalled()
    expect(http).not.toHaveBeenCalled()
  })
  it('不将鉴权、数据库、连接或凭据信息用于外发解释', () => {
    for (const message of [
      'api_key=sample',
      'bearer sample',
      'https://example.org',
      'postgresql://test',
      'a@sample.net',
      '10.1.1.1',
      'token',
      'sEcReT',
      '用户凭据',
      'data:image/jpeg',
      '00000000-0000-0000-0000-000000000000',
    ]) {
      expect(clientFeedback(new ApiError(422, 'ERR', message), true)).toBeUndefined()
    }
    for (const status of [401, 403, 409, 412, 429, 502])
      expect(clientFeedback(new ApiError(status, 'ERR', '请求失败'), true)).toBeUndefined()
    expect(Array.from(clientFeedback(new Error('长'.repeat(500)), true) ?? '')).toHaveLength(400)
  })
})

it.each([true, false])('控制许可与口语指代分开，追问不能发起操作 · controlBlocked=%s', async (controlBlocked) => {
  const o = opts('把那个除灰的家伙移到……')
  o.send.mockResolvedValue({ ...reply('要把空气净化器移到哪里？'), subject: 1, controlBlocked })
  await editorTurn(o)
  expect(o.remember).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'p', inferred: true }))
  expect(http).not.toHaveBeenCalled()
  expect(o.saving).not.toHaveBeenCalled()
  const target = o.remember.mock.calls.at(-1)?.[0]
  const again = opts('书房右下角')
  again.send.mockResolvedValue(reply('收到'))
  await editorTurn({ ...again, focus: target })
  expect(again.send).toHaveBeenCalledWith(
    expect.objectContaining({
      focusItem: 1,
      placementContext: expect.objectContaining({ roomIndex: 1, relation: 'bottomRight' }),
    }),
  )
})
it('模型的追问不能盖过用户已经点名的主体', async () => {
  const o = opts('把空气净化器移到……')
  o.send.mockResolvedValue({ ...reply('你是在说餐桌吗？'), subject: 2 })
  await editorTurn(o)
  expect(o.remember).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'p' }))
  expect(http).not.toHaveBeenCalled()
})
