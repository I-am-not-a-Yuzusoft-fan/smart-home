import { afterEach, expect, it, vi } from 'vitest'
import { capturePlanGuard, fetchApi, startPlanSession } from './planSession.ts'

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

it('同一户型页串行提交写入，下一步使用上一笔响应的版本号，控制请求不带布局头', async () => {
  let finish!: (value: Response) => void
  const firstWrite = new Promise<Response>((resolve) => { finish = resolve })
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response('{}', { headers: { 'X-Plan-Revision': 'r1' } }))
    .mockReturnValueOnce(firstWrite)
    .mockResolvedValueOnce(new Response('{}'))
    .mockResolvedValueOnce(new Response('{}', { headers: { 'X-Plan-Revision': 'r3' } }))
    .mockResolvedValueOnce(new Response('[]'))
  vi.stubGlobal('fetch', fetch)
  const close = startPlanSession(vi.fn(), vi.fn())
  try {
    await fetchApi('/api/plan', {})
    const one = fetchApi('/api/items/abc', { method: 'PATCH' })
    const two = fetchApi('/api/items/import', { method: 'POST' })
    await Promise.resolve()
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetch.mock.calls[1][1].headers.get('X-Plan-Revision')).toBe('r1')
    await fetchApi('/api/items/abc/commands', { method: 'POST' })
    expect(fetch.mock.calls[2][1].headers.get('X-Plan-Revision')).toBeNull()
    finish(new Response('{}', { headers: { 'X-Plan-Revision': 'r2' } }))
    await Promise.all([one, two])
    expect(fetch.mock.calls[3][1].headers.get('X-Plan-Revision')).toBe('r2')
    await fetchApi('/api/items?kind=device', {})
    expect(fetch.mock.calls[4][1].headers.get('X-Plan-Revision')).toBe('r3')
  } finally { close() }
})

it('冲突后暂停后续写入直到重新读取，换页前排队的请求不得发出', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response('{}', { headers: { 'X-Plan-Revision': 'old' } }))
    .mockResolvedValueOnce(new Response('{}', { status: 409, headers: { 'X-Plan-History': 'stale' } }))
    .mockResolvedValueOnce(new Response('{}', { headers: { 'X-Plan-Revision': 'fresh' } }))
    .mockResolvedValueOnce(new Response('{}', { headers: { 'X-Plan-Revision': 'saved' } }))
  vi.stubGlobal('fetch', fetch)
  const close = startPlanSession(vi.fn(), vi.fn())
  try {
    await fetchApi('/api/plan', {})
    await fetchApi('/api/plan/underlay', { method: 'PATCH' })
    await expect(fetchApi('/api/walls', { method: 'POST' })).rejects.toThrow('重新读取')
    expect(fetch).toHaveBeenCalledTimes(2)
    await fetchApi('/api/plan', {})
    await fetchApi('/api/walls', { method: 'POST' })
    expect(fetch.mock.calls[3][1].headers.get('X-Plan-Revision')).toBe('fresh')
    const pending = fetchApi('/api/walls', { method: 'POST' })
    close()
    await expect(pending).rejects.toThrow('页面')
    expect(fetch).toHaveBeenCalledTimes(4)
  } finally { close() }
})

it('慢模型与排队中的 Agent 操作均不能落到新的手工编辑上', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response('{}', { headers: { 'X-Plan-Revision': 'first' } }))
    .mockResolvedValueOnce(new Response('{}', { headers: { 'X-Plan-Revision': 'second' } }))
  vi.stubGlobal('fetch', fetch)
  const close = startPlanSession(vi.fn(), vi.fn())
  try {
    await fetchApi('/api/plan', {})
    const current=capturePlanGuard()
    expect(current()).toBe(true)
    const manual=fetchApi('/api/items', {method:'POST'})
    const apply=fetchApi('/api/agent/plan', {method:'POST'})
    const undo=fetchApi('/api/plan/history',{method:'POST',headers:{'X-Agent-Undo':'1'}})
    await manual
    await expect(apply).rejects.toThrow('户型已变化')
    await expect(undo).rejects.toThrow('户型已变化')
    expect(current()).toBe(false)
    expect(fetch).toHaveBeenCalledTimes(2)
  } finally { close() }
})
