import { describe, expect, it } from 'vitest'
import type { Item, ItemType } from '../../api/client.ts'
import { deviceLabels } from './deviceLabels.ts'

const device = (id: string, x: number, y: number): Item => ({
  id, x, y, typeKey: 'lamp', roomName: '走廊', kind: 'device', name: '灯', rotation: 0,
})
const types = new Map([['lamp', { defaultWidth: 38, defaultDepth: 60 } as ItemType]])

describe('设备标签避让', () => {
  it('密集区域优先保留选中项，其他项无位置时折叠', () => {
    const items = Array.from({ length: 8 }, (_, i) => device(String(i), 100, 120))
    const labels = deviceLabels(items, types, 1, '7')
    expect(labels.has('7')).toBe(true)
    expect(labels.size).toBeLessThan(items.length)
    for (const [id, a] of labels) {
      for (const [other, b] of labels) {
        if (id !== other) expect(Math.abs(a.y - b.y) >= a.height || Math.abs(a.x - b.x) >= a.width).toBe(true)
      }
    }
  })
  it('缩小时只显示选中项，放大时相同标签均可显示', () => {
    const items = [device('a', 100, 130), device('b', 390, 130)]
    expect([...deviceLabels(items, types, .2, 'b').keys()]).toEqual(['b'])
    expect(deviceLabels(items, types, 1.5, null).size).toBe(2)
  })
})
