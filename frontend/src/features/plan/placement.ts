import type { Item, ItemType, Plan } from '../../api/client.ts'
import { checkItemPlacementCollision, snapFloorItemToWall } from './collision.ts'
import { clampWallOffset, nearestWallAnchor, type Pt } from './geometry.ts'

export type Placement = {
  type: ItemType
  x: number
  y: number
  rotation: number
  wallId?: string
  wallOffset?: number
  blocked?: string
  snapped?: boolean
}

export function coordinatePlacement(
  type: ItemType, x: string, y: string, scale: number,
  plan: Pick<Plan, 'walls' | 'openings'>, items: Item[], types: Map<string, ItemType>,
): Placement | null {
  if ([x, y].some((value) => !value.trim() || !Number.isFinite(+value) || +value < 0 || +value > 5000)) return null
  return placementAt(type, { x: +x, y: +y }, scale, false, plan, items, types)
}

/** 详情面板修改已有物品时，按拖拽的规则校验新坐标与旋转。仅改名或分配房间不重新吸附。 */
export function editedPlacement(
  item: Item, patch: Partial<Pick<Item, 'x' | 'y' | 'rotation'>>, scale: number,
  plan: Pick<Plan, 'walls' | 'openings'>, items: Item[], types: Map<string, ItemType>,
) {
  const x = patch.x ?? item.x
  const y = patch.y ?? item.y
  const rotation = patch.rotation ?? item.rotation
  if (item.wallId || (x === item.x && y === item.y && rotation === item.rotation)) return
  const type = types.get(item.typeKey)
  if (!type) throw new Error('物品类型已变化，请重新读取。')
  if ([x, y].some((v) => !Number.isFinite(v) || v < 0 || v > 5000) ||
      !Number.isFinite(rotation) || rotation < 0 || rotation > 360) throw new Error('请检查坐标范围和角度。')
  const placement = placementAt(type, { x, y }, scale, false, plan, items, types, { ...item, rotation })
  if (placement.blocked) throw new Error(placement.blocked.replace('（Alt 强制放置）', ''))
  return placement
}

// 预览与落库使用同一组世界坐标、吸附和碰撞规则。
export function placementAt(
  type: ItemType, point: Pt, scale: number, force: boolean,
  plan: Pick<Plan, 'walls' | 'openings'>, items: Item[], types: Map<string, ItemType>, moving?: Item,
): Placement {
  const x = Math.round(point.x)
  const y = Math.round(point.y)
  const base = { type, x, y, rotation: moving?.rotation ?? 0 }
  if (moving?.wallId || type.mount === 'wall') {
    const anchor = nearestWallAnchor(plan.walls, point.x, point.y, 40 / scale)
    if (!anchor) return { ...base, blocked: '请靠近墙面' }
    const wall = plan.walls.find(w => w.id === anchor.wallId)
    if (Math.abs(wall?.arcExtent ?? 0) >= 0.5) return { ...base, blocked: '请选择直墙' }
    if (anchor.length < type.defaultWidth) return { ...base, blocked: '墙面宽度不足' }
    const wallOffset = clampWallOffset(Math.max(type.defaultWidth / 2, anchor.offset), type.defaultWidth, anchor.length)
    const angle = anchor.rotation * Math.PI / 180
    return {
      type, wallId: anchor.wallId, wallOffset, rotation: anchor.rotation, snapped: true,
      x: anchor.x + Math.cos(angle) * (wallOffset - anchor.offset),
      y: anchor.y + Math.sin(angle) * (wallOffset - anchor.offset),
    }
  }
  const snap = force ? base : snapFloorItemToWall(type.key, x, y, type.defaultDepth, base.rotation, plan.walls)
  const result = { ...base, ...snap, x: Math.round(snap.x), y: Math.round(snap.y) }
  if ([result.x, result.y].some(n => n < 0 || n > 5000)) return { ...result, blocked: '超出绘图范围' }
  if (force) return result
  const check = checkItemPlacementCollision(
    { id: moving?.id, typeKey: type.key, ...result }, items, plan.walls, plan.openings, types,
  )
  return check.ok ? result : { ...result, blocked: check.reason + '（Alt 强制放置）' }
}
