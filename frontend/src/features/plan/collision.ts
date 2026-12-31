import { isTableObject, tableSurfaces } from './tabletop.ts'
import type { Item, ItemType, Mount, Opening, Wall } from '../../api/client.ts'
import { MODEL_MANIFEST } from '../assets/modelCatalog.ts'
import { nearestWallAnchor } from './geometry.ts'

export type SpatialLayer = 'ceiling' | 'wall' | 'tabletop' | 'floor'

const TABLETOP_KEYS = new Set([
  'sensor_th',
  'sensor_lux',
  'sensor_pir',
  'door_sensor',
  'smart_plug',
])
const WALL_SNAP_FLOOR_KEYS = new Set(['sofa', 'bed', 'wardrobe', 'desk', 'smart_tv', 'ac'])

export type OBB2D = {
  cx: number
  cy: number
  hw: number
  hd: number
  ux: number
  uy: number
  vx: number
  vy: number
}

export function itemLayerOf(typeKey: string, mount?: Mount): SpatialLayer {
  if (mount === 'ceiling') return 'ceiling'
  if (mount === 'wall') return 'wall'
  if (isTableObject(typeKey) || TABLETOP_KEYS.has(typeKey)) return 'tabletop'
  return 'floor'
}

export function makeOBB2D(cx: number, cy: number, width: number, depth: number, rotationDeg: number): OBB2D {
  const rad = (rotationDeg * Math.PI) / 180
  const cos = Math.cos(rad)
  const sin = Math.sin(rad)
  return {
    cx,
    cy,
    hw: Math.max(1, width / 2),
    hd: Math.max(1, depth / 2),
    ux: cos,
    uy: sin,
    vx: -sin,
    vy: cos,
  }
}

/** 分离轴定理（SAT）判断两个旋转矩形是否重叠（允许微小容差 marginCm 避免紧挨报错）。 */
export function obbsIntersect(a: OBB2D, b: OBB2D, marginCm = 2): boolean {
  const dx = b.cx - a.cx
  const dy = b.cy - a.cy
  const ahw = Math.max(1, a.hw - marginCm)
  const ahd = Math.max(1, a.hd - marginCm)
  const bhw = Math.max(1, b.hw - marginCm)
  const bhd = Math.max(1, b.hd - marginCm)

  const axes: Array<[number, number]> = [
    [a.ux, a.uy],
    [a.vx, a.vy],
    [b.ux, b.uy],
    [b.vx, b.vy],
  ]
  for (const [ax, ay] of axes) {
    const dist = Math.abs(dx * ax + dy * ay)
    const ra = ahw * Math.abs(a.ux * ax + a.uy * ay) + ahd * Math.abs(a.vx * ax + a.vy * ay)
    const rb = bhw * Math.abs(b.ux * ax + b.uy * ay) + bhd * Math.abs(b.vx * ax + b.vy * ay)
    if (dist >= ra + rb) return false
  }
  return true
}

export function pointInOBB(px: number, py: number, box: OBB2D): boolean {
  const dx = px - box.cx
  const dy = py - box.cy
  const projU = Math.abs(dx * box.ux + dy * box.uy)
  const projV = Math.abs(dx * box.vx + dy * box.vy)
  return projU <= box.hw && projV <= box.hd
}

/** 为每扇门构造虚拟开门通道禁区（沿墙 width × 垂直墙面约 110cm 双向通道）。 */
export function doorClearanceOBB(wall: Wall, opening: Opening): OBB2D | null {
  if (opening.kind !== 'door' || Math.abs(wall.arcExtent) >= 0.5) return null
  const dx = wall.bx - wall.ax
  const dy = wall.by - wall.ay
  const len = Math.hypot(dx, dy)
  if (len < 1) return null
  const t = (opening.offset + opening.width / 2) / len
  const cx = wall.ax + dx * t
  const cy = wall.ay + dy * t
  const angleDeg = (Math.atan2(dy, dx) * 180) / Math.PI
  const clearanceDepth = Math.max(90, Math.min(130, opening.width * 1.15))
  return makeOBB2D(cx, cy, Math.max(40, opening.width - 6), clearanceDepth, angleDeg)
}

export type CollisionCheckResult =
  | { ok: true }
  | { ok: false; reason: string; blockerName: string }

/**
 * 2D 拖拽/新放置时的分层防穿模校验：
 * - 台灯和桌面传感器可叠放在茶几或书桌上，其他位置按落地物品核验；
 * - floor 落地大件检查：不得与同层落地物品重叠、不得挡住门洞通道。
 */
export function checkItemPlacementCollision(
  candidate: { id?: string; typeKey: string; type?: ItemType; x: number; y: number; rotation: number },
  otherItems: Item[],
  walls: Wall[],
  openings: Opening[],
  typeByKey: Map<string, ItemType>,
): CollisionCheckResult {
  // A freshly scanned sensor has a local footprint before its dedicated
  // catalogue entry exists. Use the same dimensions for preview and submit.
  const candType = typeByKey.get(candidate.typeKey) ?? candidate.type
  const layer = itemLayerOf(candidate.typeKey, candType?.mount)
  const tabletop = layer === 'tabletop' && isTableObject(candidate.typeKey)
  if (layer !== 'floor' && !tabletop) {
    return { ok: true }
  }

  const w = candType?.defaultWidth ?? 60
  const d = candType?.defaultDepth ?? 60
  const candBox = makeOBB2D(candidate.x, candidate.y, w, d, candidate.rotation)

  if (tabletop) {
    for (const wall of walls) {
      if (Math.abs(wall.arcExtent ?? 0) >= 0.5) continue
      const dx = wall.bx - wall.ax, dy = wall.by - wall.ay
      const wallBox = makeOBB2D((wall.ax + wall.bx) / 2, (wall.ay + wall.by) / 2, Math.hypot(dx, dy),
        wall.thickness ?? 10, Math.atan2(dy, dx) * 180 / Math.PI)
      if (obbsIntersect(candBox, wallBox, 0)) {
        return { ok: false, blockerName: '墙体', reason: '当前位置与墙体相交' }
      }
    }
  }

  // 1. 门洞通道禁区校验
  const wallById = new Map(walls.map((wl) => [wl.id, wl]))
  for (const op of openings) {
    if (op.kind !== 'door') continue
    const wl = wallById.get(op.wallId)
    if (!wl) continue
    const doorBox = doorClearanceOBB(wl, op)
    if (doorBox && obbsIntersect(candBox, doorBox, tabletop ? 0 : 4)) {
      return {
        ok: false,
        blockerName: '房门通道',
        reason: '当前位置会挡住房门开关通道',
      }
    }
  }

  // 2. 同层落地物品互斥校验
  for (const other of otherItems) {
    if (candidate.id && other.id === candidate.id) continue
    const otherType = typeByKey.get(other.typeKey)
    const otherLayer = itemLayerOf(other.typeKey, otherType?.mount)
    const otherTabletop = otherLayer === 'tabletop' && isTableObject(other.typeKey)
    if (otherLayer !== 'floor' && !otherTabletop) continue
    const ow = otherType?.defaultWidth ?? 60
    const od = otherType?.defaultDepth ?? 60
    const otherBox = makeOBB2D(other.x, other.y, ow, od, other.rotation)
    if (tabletop && tableSurfaces.has(other.typeKey) && pointInOBB(candidate.x, candidate.y, otherBox)) continue
    if (otherTabletop && tableSurfaces.has(candidate.typeKey) && pointInOBB(other.x, other.y, candBox)) continue
    if (obbsIntersect(candBox, otherBox, tabletop || otherTabletop ? 0 : 3)) {
      return {
        ok: false,
        blockerName: other.name,
        reason: `与「${other.name}」重叠`,
      }
    }
  }

  return { ok: true }
}

/**
 * 桌面叠加（Tabletop Stacking）3D 自动抬高计算：
 * 当台灯/床头灯/小传感器中心落在书桌或茶几范围内时，返回支撑家具顶面标高（米）。
 */
export function resolveTabletopElevationM(
  item: Pick<Item, 'id' | 'typeKey' | 'x' | 'y'>,
  allItems: Item[],
  typeByKey: Map<string, ItemType>,
): number {
  const selfType = typeByKey.get(item.typeKey)
  if (itemLayerOf(item.typeKey, selfType?.mount) !== 'tabletop') return 0

  let topM = 0
  for (const other of allItems) {
    if (other.id === item.id || !tableSurfaces.has(other.typeKey)) continue
    const otherType = typeByKey.get(other.typeKey)
    const box = makeOBB2D(
      other.x,
      other.y,
      otherType?.defaultWidth ?? 100,
      otherType?.defaultDepth ?? 60,
      other.rotation,
    )
    if (pointInOBB(item.x, item.y, box)) {
      const h = MODEL_MANIFEST[other.typeKey]?.heightM ?? 0.72
      if (h > topM) topM = h
    }
  }
  return topM
}

/**
 * 落地家具靠墙自动贴齐（blueprint3d wall-snap）：
 * 拖动大件家具靠近直墙（< maxDistCm）时，自动把背面贴紧墙边并对齐朝向。
 */
export function snapFloorItemToWall(
  typeKey: string,
  x: number,
  y: number,
  depthCm: number,
  currentRotation: number,
  walls: Wall[],
  maxDistCm = 22,
): { x: number; y: number; rotation: number; snapped: boolean } {
  if (!WALL_SNAP_FLOOR_KEYS.has(typeKey)) {
    return { x, y, rotation: currentRotation, snapped: false }
  }
  const straightWalls = walls.filter((w) => Math.abs(w.arcExtent) < 0.5)
  const anchor = nearestWallAnchor(straightWalls, x, y, maxDistCm + depthCm / 2)
  if (!anchor) {
    return { x, y, rotation: currentRotation, snapped: false }
  }
  const wall = straightWalls.find((w) => w.id === anchor.wallId)
  if (!wall) {
    return { x, y, rotation: currentRotation, snapped: false }
  }

  // 计算法线方向（指向物品所在一侧）
  const dx = wall.bx - wall.ax
  const dy = wall.by - wall.ay
  const len = Math.hypot(dx, dy)
  if (len < 1) return { x, y, rotation: currentRotation, snapped: false }

  const nx1 = -dy / len
  const ny1 = dx / len
  const vx = x - anchor.x
  const vy = y - anchor.y
  const side = vx * nx1 + vy * ny1 >= 0 ? 1 : -1
  const nx = nx1 * side
  const ny = ny1 * side

  const distFromCenterline = Math.abs(vx * nx1 + vy * ny1)
  const desiredOffset = wall.thickness / 2 + depthCm / 2 + 2
  if (Math.abs(distFromCenterline - desiredOffset) > maxDistCm) {
    return { x, y, rotation: currentRotation, snapped: false }
  }

  // 朝向与墙平行，背面贴墙（+y 朝向室内法线方向）
  const snappedRot = (((Math.atan2(ny, nx) * 180) / Math.PI - 90) % 360 + 360) % 360
  return {
    x: Math.round((anchor.x + nx * desiredOffset) * 10) / 10,
    y: Math.round((anchor.y + ny * desiredOffset) * 10) / 10,
    rotation: Math.round(snappedRot),
    snapped: true,
  }
}
