import type { Mount, Opening, Plan, Wall } from '../../api/client.ts'
import { arcPoints } from '../plan/geometry.ts'

export const CM_TO_M = 0.01
export const WALL_HEIGHT_FULL_M = 2.8
export const WALL_HEIGHT_CUTAWAY_M = 1.15

export type Vec3 = { x: number; y: number; z: number }

/**
 * 2D 平面图（cm，左上角为原点，+x 向右，+y 向下）→ 3D Three.js Y-up 世界坐标（米）。
 */
export function planPointTo3D(xCm: number, yCm: number, elevationCm = 0): Vec3 {
  return {
    x: xCm * CM_TO_M,
    y: elevationCm * CM_TO_M,
    z: yCm * CM_TO_M,
  }
}

/** 2D 顺时针旋转角（度）→ 3D 绕 Y 轴逆时针旋转角（弧度）。 */
export function planRotationTo3DYaw(rotationDeg: number): number {
  return -(rotationDeg * Math.PI) / 180
}

export type WallCutoutM = {
  id: string
  kind: 'door' | 'window'
  startM: number
  endM: number
  sillM: number
  topM: number
}

/**
 * 计算一面直墙上的门窗洞口矩形（米），确保洞口严格落在墙长与当前墙高之内。
 * 当处于矮墙剖面模式时，高于墙顶的洞口会被裁剪到墙顶。
 */
export function computeWallCutouts(wall: Wall, openings: Opening[], wallHeightM: number): WallCutoutM[] {
  const lengthM = Math.hypot(wall.bx - wall.ax, wall.by - wall.ay) * CM_TO_M
  if (lengthM < 0.05) return []

  const margin = 0.02
  const out: WallCutoutM[] = []
  for (const op of openings) {
    if (op.wallId !== wall.id) continue
    const startM = Math.max(margin, op.offset * CM_TO_M)
    const endM = Math.min(lengthM - margin, (op.offset + op.width) * CM_TO_M)
    if (endM - startM < 0.05) continue

    const sillM = Math.max(0.005, op.sill * CM_TO_M)
    const topM = Math.min(wallHeightM - 0.02, (op.sill + op.height) * CM_TO_M)
    if (topM - sillM < 0.05) continue

    out.push({ id: op.id, kind: op.kind, startM, endM, sillM, topM })
  }
  return out
}

/** 复用既有 2D 弧墙离散算法，将弧墙中心线转为米制 XZ 点列。 */
export function sampleArcWallCenterlineM(wall: Wall): Array<{ x: number; z: number }> {
  const pts = arcPoints({ x: wall.ax, y: wall.ay }, { x: wall.bx, y: wall.by }, wall.arcExtent)
  return pts.map((p) => ({ x: p.x * CM_TO_M, z: p.y * CM_TO_M }))
}

/**
 * 根据物品类型与安装方式计算 3D 底部安装标高（米），自动适应完整层高与矮墙剖面。
 */
export function computeItemElevationM(typeKey: string, mount: Mount, wallHeightM: number): number {
  if (mount === 'ceiling') {
    return Math.max(0.9, wallHeightM - 0.04)
  }
  if (mount === 'wall') {
    switch (typeKey) {
      case 'curtain':
        return 0.05
      case 'smart_window':
        return Math.min(0.9, Math.max(0.2, wallHeightM - 0.6))
      case 'smart_lock':
        return Math.min(1.02, Math.max(0.4, wallHeightM - 0.25))
      case 'light_strip':
        return Math.min(2.35, Math.max(0.85, wallHeightM - 0.15))
      default:
        return Math.min(1.3, Math.max(0.5, wallHeightM * 0.5))
    }
  }
  // 空调虽在 seed 中默认 mount='floor'，在 3D 中做壁挂高度或落地柜机：这里做高挂效果更贴近现代家居，
  // 矮墙模式下自动降到墙内可见高度。
  if (typeKey === 'ac') {
    return wallHeightM >= 2.2 ? 2.15 : Math.max(0.7, wallHeightM - 0.38)
  }
  return 0
}

/**
 * 色温（2700K 暖黄 ↔ 6500K 冷白）线性映射到柔和 sRGB Hex 色值，供 2D 光晕与 3D 灯光共用。
 */
export function colorTempToHex(kelvin: number): string {
  const t = Math.max(0, Math.min(1, (kelvin - 2700) / (6500 - 2700)))
  // 2700K: (255, 190, 115) -> 4000K: (255, 241, 220) -> 6500K: (220, 238, 255)
  const r = t < 0.5 ? 255 : Math.round(255 - (t - 0.5) * 2 * 35)
  const g = t < 0.5 ? Math.round(190 + t * 2 * 51) : Math.round(241 - (t - 0.5) * 2 * 3)
  const b = t < 0.5 ? Math.round(115 + t * 2 * 105) : Math.round(220 + (t - 0.5) * 2 * 35)
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`
}

export type PlanBoundsM = {
  minX: number
  maxX: number
  minZ: number
  maxZ: number
  centerX: number
  centerZ: number
  span: number
}

/** 计算整个户型在 3D 中的包围盒与中心，用于自动对齐等轴/顶视/室内漫游相机预设。 */
export function computePlanBoundsM(plan: Pick<Plan, 'corners' | 'walls'>): PlanBoundsM {
  if (plan.corners.length === 0 && plan.walls.length === 0) {
    return { minX: 0, maxX: 4, minZ: 0, maxZ: 3, centerX: 2, centerZ: 1.5, span: 5 }
  }
  let minX = Infinity
  let maxX = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity
  const push = (xCm: number, yCm: number) => {
    const x = xCm * CM_TO_M
    const z = yCm * CM_TO_M
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (z < minZ) minZ = z
    if (z > maxZ) maxZ = z
  }
  for (const c of plan.corners) push(c.x, c.y)
  for (const w of plan.walls) {
    push(w.ax, w.ay)
    push(w.bx, w.by)
  }
  const span = Math.max(3, Math.hypot(maxX - minX, maxZ - minZ))
  return {
    minX,
    maxX,
    minZ,
    maxZ,
    centerX: (minX + maxX) / 2,
    centerZ: (minZ + maxZ) / 2,
    span,
  }
}

/**
 * 判断一面直墙在「智能避让」模式下是否属于挡在相机与房间中心之间的近处外墙。
 * 供 StraightWall3D 与挂在该外墙上的窗帘/推窗器/灯带共用同一判据，确保缩放完全同步。
 */
export function isExteriorWallSmartHidden(
  wall: Wall,
  bounds: PlanBoundsM,
  camX: number,
  camZ: number,
): boolean {
  const midX = ((wall.ax + wall.bx) / 2) * CM_TO_M
  const midZ = ((wall.ay + wall.by) / 2) * CM_TO_M
  const isExterior =
    Math.abs(midX - bounds.minX) < 0.25 ||
    Math.abs(midX - bounds.maxX) < 0.25 ||
    Math.abs(midZ - bounds.minZ) < 0.25 ||
    Math.abs(midZ - bounds.maxZ) < 0.25
  if (!isExterior) return false

  const outX = midX - bounds.centerX
  const outZ = midZ - bounds.centerZ
  const outLen = Math.hypot(outX, outZ) || 1
  const vx = camX - midX
  const vz = camZ - midZ
  const vLen = Math.hypot(vx, vz) || 1
  return (outX / outLen) * (vx / vLen) + (outZ / outLen) * (vz / vLen) > 0.22
}
