import { afterEach, expect, it, vi } from 'vitest'
import { getMe, listItems, login } from './client.ts'
import { endAccess, listenForSessionChange, notifyOtherTabs } from './sessionBoundary.ts'

afterEach(() => { vi.unstubAllGlobals() })

it('退出后旧请求即使成功也不能恢复私有数据', async () => {
  let finish!: (value: Response) => void
  const pending = new Promise<Response>((resolve) => { finish = resolve })
  vi.stubGlobal('fetch', vi.fn(() => pending))
  const old = listItems()
  endAccess()
  finish(Response.json([{ name: '之前家庭的主卧' }]))
  await expect(old).rejects.toThrow('会话已更新')
})

it('受保护请求无效触发清屏，登录失败和首次身份检查不会重复触发', async () => {
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: { message: '失效' } }, { status: 401 })))
  const changed = vi.fn()
  const close = listenForSessionChange(changed)
  try {
    await getMe().catch(() => null)
    await login('user', 'test').catch(() => null)
    expect(changed).not.toHaveBeenCalled()
    await listItems().catch(() => null)
    expect(changed).toHaveBeenCalledExactlyOnceWith('expired')
  } finally { close() }
})

it('只在同源变更时通知其他页面，无数据、令牌和账号明文', async () => {
  vi.stubGlobal('window', new EventTarget())
  const changed = vi.fn()
  const close = listenForSessionChange(changed)
  const other = new BroadcastChannel('smart-home:account')
  const peer = vi.fn()
  other.onmessage = (event) => peer(event.data)
  try {
    notifyOtherTabs()
    await vi.waitFor(() => expect(peer).toHaveBeenCalledExactlyOnceWith('changed'))
    expect(changed).not.toHaveBeenCalled()
    other.postMessage('changed')
    await vi.waitFor(() => expect(changed).toHaveBeenCalledExactlyOnceWith('changed'))
  } finally { close(); other.close() }
})
