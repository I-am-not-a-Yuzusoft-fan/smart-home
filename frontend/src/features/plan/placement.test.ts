import { describe, expect, it } from 'vitest'
import type { ItemType, Wall } from '../../api/client.ts'
import { coordinatePlacement, editedPlacement, placementAt } from './placement.ts'

const sofa: ItemType = {
  key: 'sofa', kind: 'furniture', name: '沙发', mount: 'floor',
  defaultWidth: 180, defaultDepth: 80, capabilities: [], capabilitiesVersion: 1,
}
const wall: Wall = { id: 'wall', aId: 'a', bId: 'b', ax: 0, ay: 0, bx: 500, by: 0, thickness: 10, arcExtent: 0 }
const plan = { walls: [wall], openings: [] }
const types = new Map([[sofa.key, sofa]])

describe('拖拽放置', () => {
  it('键盘改坐标或角度检查碰撞，原物品不与自身碰撞，单纯改名不重定位', () => {
    const item = { id: '1', name: '一号沙发', typeKey: sofa.key, kind: sofa.kind, x: 320, y: 200, rotation: 0 }
    const items = [item, { ...item, id: '2', name: '二号沙发', x: 140 }]
    const edit = (patch: Partial<typeof item>) => editedPlacement(item, patch, 1, plan, items, types)
    expect(edit({ name: '沙发' })).toBeUndefined()
    expect(edit({ rotation: 90 })).toMatchObject({ x: 320, y: 200, rotation: 90 })
    expect(edit({ x: 400, y: 50 })).toMatchObject({ x: 400, y: 47, snapped: true })
    expect(() => edit({ x: 305 })).toThrow('二号沙发')
    expect(() => edit({ x: -1 })).toThrow('坐标')
  })
  it('键盘与拖拽共用吸附、碰撞和边界检查，空输入不能当成零', () => {
    const existing = [{ id: '1', name: '长沙发', typeKey: sofa.key, kind: sofa.kind, x: 140, y: 200, rotation: 0 }]
    expect(coordinatePlacement(sofa, '310', '200', 1, plan, existing, types)?.blocked).toContain('长沙发')
    expect(coordinatePlacement(sofa, '320.3', '50', 1, plan, [], types))
      .toEqual(placementAt(sofa, { x: 320.3, y: 50 }, 1, false, plan, [], types))
    for (const x of ['', 'NaN', '5001', '-1']) expect(coordinatePlacement(sofa, x, '20', 1, plan, [], types)).toBeNull()
  })

  it('使用默认进深吸附，按住 Alt 保留光标原位', () => {
    const point = { x: 320.3, y: 50 }
    expect(placementAt(sofa, point, 1, false, plan, [], types)).toMatchObject({ x: 320, y: 47, snapped: true })
    expect(placementAt(sofa, point, 1, true, plan, [], types)).toMatchObject({ x: 320, y: 50 })
  })

  it('按占地宽度拦截重叠，即使中心点不在另一件家具内', () => {
    const here = { x: 300, y: 200 }
    const existing = [{ id: '1', name: '长沙发', typeKey: sofa.key, kind: sofa.kind, x: 140, y: 200, rotation: 0 }]
    expect(placementAt(sofa, here, 1, false, plan, existing, types).blocked).toContain('长沙发')
    expect(placementAt(sofa, here, 1, true, plan, existing, types).blocked).toBeUndefined()
  })

  it('挂墙吸附距离跟随缩放，靠近墙端时钳制偏移', () => {
    const curtain: ItemType = { ...sofa, key: 'curtain', mount: 'wall' }
    const point = { x: 5, y: 32 }
    expect(placementAt(curtain, point, 2, false, plan, [], types).blocked).toBe('请靠近墙面')
    expect(placementAt(curtain, point, 1, false, plan, [], types)).toMatchObject({ wallId: 'wall', wallOffset: 90, x: 90, y: 0 })
  })
})
