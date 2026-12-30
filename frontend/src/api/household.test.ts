import { afterEach, describe, expect, it, vi } from 'vitest'
import { executeButler, listHouseholdMembers, runMode, sendItemCommand } from './client.ts'

afterEach(() => vi.unstubAllGlobals())

describe('微家庭接口约定', () => {
  it('成员响应是顶层数组，受限成员授权不被丢弃', async () => {
    const members = [{ id: 'a', displayName: '照护者', role: 'member', policy: { restricted: true, grants: [] } }]
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(members)))
    const list = await listHouseholdMembers()
    expect(list[0]?.policy?.restricted).toBe(true)
  })
  it('门锁确认按单次目标发送，普通操作不会继承，时间戳保持后端精度', async () => {
    const fetch = vi.fn(async (_path: string, _args: RequestInit) => Response.json({ status: 'ok' }))
    vi.stubGlobal('fetch', fetch)
    const version = '2026-08-14T21:06:09.123456Z'
    await sendItemCommand('door', { requestId: 'one', capabilityKey: 'locked', value: true, expectedUpdatedAt: version }, true)
    await sendItemCommand('lamp', { requestId: 'two', capabilityKey: 'on', value: true })
    const [, a] = fetch.mock.calls[0]
    const [, b] = fetch.mock.calls[1]
    expect(new Headers(a.headers).get('X-Confirm-Device')).toBe('door')
    expect(JSON.parse(a.body as string).expectedUpdatedAt).toBe(version)
    expect(new Headers(b.headers).has('X-Confirm-Device')).toBe(false)
    expect(new Headers(b.headers).get('X-Requested-With')).toBe('fetch')
  })
  it('全家离家带已预览的版本和独立请求号，管家提交原票据但不带手动解锁请求头', async () => {
    const fetch = vi.fn(async (_path: string, _args: RequestInit) => Response.json({ status: 'ok' }))
    vi.stubGlobal('fetch', fetch)
    await runMode('depart', 'run1', true, 'v1')
    await executeButler({ actions: [{ itemId: 'lamp', capabilityKey: 'on', value: false }], confirmationToken: 'one-use' })
    expect(JSON.parse(fetch.mock.calls[0][1].body as string)).toEqual({ requestId: 'run1', confirmHousehold: true, expectedUpdatedAt: 'v1' })
    expect(JSON.parse(fetch.mock.calls[1][1].body as string).confirmationToken).toBe('one-use')
    expect(new Headers(fetch.mock.calls[1][1].headers).has('X-Confirm-Device')).toBe(false)
  })
})
