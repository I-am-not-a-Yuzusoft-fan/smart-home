import { afterEach, expect, it, vi } from 'vitest'
import { fetchApi, startPlanSession } from './planSession.ts'

it('保留设备超时的 JSON 错误类型，避免误把有回执的失败改成普通网络错误', async () => {
  const fetch = vi.fn(async () => Response.json({ error: { code: 'DEVICE_TIMEOUT' } }, { status: 503 }))
  vi.stubGlobal('fetch', fetch)
  const response = await fetchApi('/api/items/abc/commands', { method: 'POST' })
  expect(JSON.parse(response.text).error.code).toBe('DEVICE_TIMEOUT')
  expect(fetch).toHaveBeenCalledOnce()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('重试读请求，包括收到响应头后连接中断', async () => {
  vi.useFakeTimers()
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response('', { status: 503 }))
    .mockResolvedValueOnce({ status: 200, text: async () => { throw new TypeError('fetch failed') } })
    .mockResolvedValueOnce(new Response('ok'))
  vi.stubGlobal('fetch', fetch)
  const read = fetchApi('/api/plan', {})
  await vi.runAllTimersAsync()
  expect((await read).text).toBe('ok')
  expect(fetch).toHaveBeenCalledTimes(3)
})

it('同一页共享历史标识，保存中断不会重发或扣减历史', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response('{}', { headers: { 'X-Plan-History': '{"undo":2,"redo":0,"dirty":true}' } }))
    .mockRejectedValueOnce(new TypeError('fetch failed'))
  vi.stubGlobal('fetch', fetch)
  const changed = vi.fn()
  const problem = vi.fn()
  const close = startPlanSession(changed, problem)
  try {
    await fetchApi('/api/plan', {})
    await expect(fetchApi('/api/items', { method: 'POST' })).rejects.toThrow('保存结果未知')
    const id = fetch.mock.calls[0][1].headers.get('X-Plan-Page')
    expect(id).toBeTruthy()
    expect(fetch.mock.calls[1][1].headers.get('X-Plan-Page')).toEqual(id)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(changed).toHaveBeenCalledExactlyOnceWith({ undo: 2, redo: 0, dirty: true })
    expect(problem).toHaveBeenCalledOnce()
  } finally {
    close()
  }
})

it('删除历史中引用的模板时清除不可恢复的撤销入口', async () => {
  const fetch = vi.fn().mockResolvedValue(new Response(null, {
    status: 204, headers: { 'X-Plan-History': 'stale' },
  }))
  vi.stubGlobal('fetch', fetch)
  const changed = vi.fn()
  const problem = vi.fn()
  const close = startPlanSession(changed, problem)
  try {
    await fetchApi('/api/item-types/my_lamp', { method: 'DELETE' })
    expect(fetch.mock.calls[0][1].headers.get('X-Plan-Page')).toBeTruthy()
    expect(changed).toHaveBeenCalledExactlyOnceWith({ undo: 0, redo: 0, dirty: false })
    expect(problem).toHaveBeenCalledWith(expect.stringContaining('刷新页面'))
  } finally {
    close()
  }
})
