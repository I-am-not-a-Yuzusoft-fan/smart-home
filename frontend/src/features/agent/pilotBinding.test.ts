import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bindMijiaItem, type Item } from '../../api/client'
import { capturePlanGuard, fetchApi, startPlanSession } from '../../api/planSession'
import type { AssistantScope } from './AgentProvider'
import { BindingCard } from './BindingCard'
import { bindingIntent, bindingSummary } from './bindingIntent'
import { editorTurn } from './editorTurn'

const lamp: Item = {
  id: 'old',
  name: '米家台灯',
  kind: 'device',
  typeKey: 'mijia_desk_lamp',
  roomName: '书房',
  x: 100,
  y: 100,
  rotation: 0,
  attrs: { binding: { model: 'private-model', deviceId: 'old-identity', ip: '192.168.1.9' } },
}
const stale = { op: 'bindDevice', item: 1 } as const

afterEach(() => vi.unstubAllGlobals())

describe('家庭首次接入与再次扫码', () => {
  it('首次扫码不由模型选择设备，取消后再请求其他品类不沿用上一张卡', () => {
    const first = bindingIntent('给我接入米家智能设备', [], stale)!
    expect(first).toEqual({ title: '米家智能设备' })
    const card = renderToStaticMarkup(
      createElement(BindingCard, { request: first, waiting: false, open: vi.fn(), cancel: vi.fn() }),
    )
    expect(card).toContain('取消绑定')
    expect(bindingSummary()).toContain('已取消')
    expect(bindingIntent('添加米家门磁', [lamp], stale)).toEqual({ title: first.title, typeKey: 'door_sensor' })
  })

  it('再绑定一盏是新增，重新绑定原灯才带旧物品编号', () => {
    expect(bindingIntent('再绑定一盏米家台灯', [lamp], stale)).toEqual({
      title: '米家智能设备',
      typeKey: 'mijia_desk_lamp',
    })
    const sameName = { ...lamp, id: 'other', roomName: '客厅', attrs: {} }
    const again = bindingIntent('重新扫码绑定书房的米家台灯', [sameName, lamp], stale)
    expect(again).toMatchObject({ title: '书房 · 米家台灯', itemId: 'old' })
    expect(JSON.stringify(again)).not.toMatch(/private-model|old-identity|192\.168/)
  })

  it('用户明确放弃时，错误的工具提案不能重新打开扫码卡', () => {
    expect(bindingIntent('米家台灯算了，不绑了', [lamp], stale)).toBeUndefined()
    expect(bindingIntent('米家台灯算了，改绑门磁', [lamp], stale)).toEqual({
      title: '米家智能设备',
      typeKey: 'door_sensor',
    })
  })

  it('控制已绑定的台灯时，模型误提扫码不能变成重新授权', () => {
    expect(bindingIntent('打开书房的米家台灯', [lamp], stale)).toBeUndefined()
    expect(bindingIntent('书房的米家台灯已经绑定了', [lamp], stale)).toBeUndefined()
    expect(bindingIntent('书房的米家台灯已经扫码绑定了', [lamp], stale)).toBeUndefined()
  })

  it('绑定回执丢失时不会重发，重新读图后旧卡仍无效', async () => {
    const response = (rev: string) => new Response('{}', { headers: { 'X-Plan-Revision': rev } })
    const request = vi.fn().mockResolvedValueOnce(response('old')).mockRejectedValueOnce(new TypeError('offline'))
    vi.stubGlobal('fetch', request)
    const end = startPlanSession(vi.fn(), vi.fn())
    try {
      await fetchApi('/api/plan', {})
      const current = capturePlanGuard()
      const submit = () => bindMijiaItem(lamp.id, { sessionId: 'local', deviceId: 'old-identity' })
      await expect(submit()).rejects.toThrow(/结果未知/)
      expect(current()).toBe(false)
      await expect(submit()).rejects.toThrow(/重新读取/)
      request.mockResolvedValueOnce(response('new'))
      await fetchApi('/api/plan', {})
      expect(request.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1)
      expect(current()).toBe(false)
      expect(capturePlanGuard()()).toBe(true)
    } finally {
      end()
    }
  })

  it('等待回复时已切换家庭，旧提案不会产生卡片或发出写请求', async () => {
    const request = vi.fn(async () => new Response('{}', { headers: { 'X-Plan-Revision': 'old' } }))
    vi.stubGlobal('fetch', request)
    const end = startPlanSession(vi.fn(), vi.fn())
    try {
      await fetchApi('/api/plan', {})
      request.mockClear()
      const openMijiaBinding = vi.fn()
      const scope = {
        user: { role: 'admin', id: 'a', householdId: 'home', accessRevision: 'a1' },
        canEdit: true,
        items: [],
        types: [],
        plan: { walls: [], openings: [], rooms: [] },
        openMijiaBinding,
      } as unknown as AssistantScope
      const result = await editorTurn({
        scope,
        text: '接入米家智能设备',
        history: [],
        session: 'old',
        signal: new AbortController().signal,
        remember: vi.fn(),
        propose: vi.fn(),
        saving: vi.fn(),
        send: async () => {
          end()
          return {
            status: 'answer',
            source: 'keyword-fallback',
            intent: { room: '', device: '', action: '' },
            actions: [],
            highRisk: false,
            emotion: '中性',
            reply: '',
            edit: { op: 'bindDevice' },
          }
        },
      })
      expect(result).toEqual({ notice: expect.stringContaining('未发起绑定') })
      expect(openMijiaBinding).not.toHaveBeenCalled()
      expect(request).not.toHaveBeenCalled()
    } finally {
      end()
    }
  })
})
