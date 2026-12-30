import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules() })

describe('蓝绿切换保护', () => {
  it('回送已知构建号。异版本回执终止当前页面，后续写入不会自动重试', async () => {
    const { publicConfig, sendItemCommand } = await import('./client.ts')
    const { onBuildChange } = await import('./buildFence.ts')
    const changed = vi.fn()
    const close = onBuildChange(changed)
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ buildId: 'blue', version: '1.1', channel: 'stable' }))
      .mockResolvedValueOnce(Response.json({ error: { code: 'CONFLICT' } }, { status: 409, headers: { 'X-App-Build': 'green' } }))
    vi.stubGlobal('fetch', fetch)
    const action = () => sendItemCommand('lamp', { requestId: 'one', capabilityKey: 'on', value: false })
    try {
      await publicConfig()
      await expect(action()).rejects.toThrow('版本')
      expect(new Headers(fetch.mock.calls[1][1].headers).get('X-App-Build')).toBe('blue')
      expect(changed).toHaveBeenCalledOnce()
      await expect(action()).rejects.toThrow('版本')
      expect(fetch).toHaveBeenCalledTimes(2)
    } finally { close() }
  })
  it('首次身份检查的响应头可用于认证，公共配置版本或渠道变化同样要求重新加载', async () => {
    const { publicConfig, getMe, login } = await import('./client.ts')
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({}, { status: 401, headers: { 'X-App-Build': 'blue' } }))
      .mockResolvedValueOnce(Response.json({ version: 'v', channel: 'stable', buildId: 'blue' }))
      .mockResolvedValueOnce(Response.json({ id: 'abc' }))
      .mockResolvedValueOnce(Response.json({ version: 'v', channel: 'latest', buildId: 'blue' }))
    vi.stubGlobal('fetch', fetch)
    await expect(getMe()).rejects.toMatchObject({ status: 401 })
    await publicConfig()
    await login('fake', 'fake')
    expect(new Headers(fetch.mock.calls[2][1].headers).get('X-App-Build')).toBe('blue')
    await expect(publicConfig()).rejects.toThrow('版本')
  })
  it('同版本普通 409 保留业务冲突，不影响重新读取已授权信息', async () => {
    const { publicConfig, savePolicy, getMe } = await import('./client.ts')
    const headers = { 'X-App-Build': 'blue' }
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ buildId: 'blue', channel: 'stable', version: '1' }, { headers }))
      .mockResolvedValueOnce(Response.json({ error: { code: 'CONFLICT' } }, { headers, status: 409 }))
      .mockResolvedValueOnce(Response.json({ accessRevision: 'new' }, { headers }))
    vi.stubGlobal('fetch', fetch)
    await publicConfig()
    await expect(savePolicy('abc', { restricted: true, grants: [] })).rejects.toMatchObject({ status: 409 })
    await expect(getMe()).resolves.toEqual({ accessRevision: 'new' })
  })
})
