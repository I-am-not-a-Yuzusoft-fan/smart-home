import type { Item, ItemType, PlanSelection, Wall } from '../../api/client.ts'
import { arcPoints, distanceToPolyline, pointInPolygon, type Pt } from './geometry.ts'

export const emptySelection: PlanSelection = { wallIds: [], itemIds: [] }
export const countOf = (s: PlanSelection) => s.wallIds.length + s.itemIds.length
export const wallPath = (w: Wall) => arcPoints({ x: w.ax, y: w.ay }, { x: w.bx, y: w.by }, w.arcExtent)

export function itemPath(i: Item, type?: ItemType): Pt[] {
  const w = (type?.defaultWidth ?? 60) / 2
  const d = (type?.defaultDepth ?? 60) / 2
  const a = i.rotation * Math.PI / 180
  return [[-w,-d],[w,-d],[w,d],[-w,d]].map(([x,y]) => ({
    x: i.x + x * Math.cos(a) - y * Math.sin(a),
    y: i.y + x * Math.sin(a) + y * Math.cos(a),
  }))
}

export function bounds(points: Pt[]) {
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity
  for (const p of points) {
    left = Math.min(left, p.x)
    top = Math.min(top, p.y)
    right = Math.max(right, p.x)
    bottom = Math.max(bottom, p.y)
  }
  return { left, right, top, bottom, x: (left + right) / 2, y: (top + bottom) / 2 }
}

export function rectangle(a: Pt, b: Pt) {
  return [a, { x: b.x, y: a.y }, b, { x: a.x, y: b.y }]
}

function cross(a: Pt, b: Pt, c: Pt) {
  return (b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y)
}

function intersects(a: Pt, b: Pt, c: Pt, d: Pt) {
  return Math.max(a.x,b.x) >= Math.min(c.x,d.x) && Math.min(a.x,b.x) <= Math.max(c.x,d.x)
    && Math.max(a.y,b.y) >= Math.min(c.y,d.y) && Math.min(a.y,b.y) <= Math.max(c.y,d.y)
    && cross(a,b,c) * cross(a,b,d) <= 0 && cross(c,d,a) * cross(c,d,b) <= 0
}

export function validPolygon(ring: Pt[]) {
  if (ring.length < 3) return false
  let area = 0
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length]
    area += a.x * b.y - a.y * b.x
    for (let j = i + 2; j < ring.length; j++) {
      if (i === 0 && j === ring.length - 1) continue
      if (intersects(a, b, ring[j], ring[(j + 1) % ring.length])) return false
    }
  }
  return Math.abs(area) > 1e-6
}

// 从左向右仅选完全包含的对象。反向框选和多边形也包含穿过边界的墙、旋转家具。
export function selectRegion(ring: Pt[], crossing: boolean, walls: Wall[], items: Item[], types: Map<string, ItemType>): PlanSelection {
  function hit(points: Pt[], closed: boolean) {
    const inside = (p: Pt) => pointInPolygon(p, ring)
    if (!crossing) return points.every(inside)
    if (points.some(inside) || (closed && pointInPolygon(ring[0], points))) return true
    return points.some((p, i) => (closed || i > 0) && ring.some((r, j) =>
      intersects(points[(i + points.length - 1) % points.length], p, r, ring[(j + 1) % ring.length])))
  }
  return {
    wallIds: walls.filter(w => hit(wallPath(w), false)).map(w => w.id),
    itemIds: items.filter(i => hit(itemPath(i, types.get(i.typeKey)), true)).map(i => i.id),
  }
}

export function changeSelection(current: PlanSelection, next: PlanSelection, toggle = false): PlanSelection {
  function merge(before: string[], added: string[]) {
    const ids = new Set(before)
    for (const id of added) {
      if (toggle && ids.has(id)) ids.delete(id)
      else ids.add(id)
    }
    return [...ids]
  }
  return { wallIds: merge(current.wallIds, next.wallIds), itemIds: merge(current.itemIds, next.itemIds) }
}

// 只在悬空端点画红圈。支路接到另一面墙中间也属于已连接。
export function looseEnds(walls: Wall[], open: Set<string>) {
  const edges = walls.map(w => ({ id: w.id, points: wallPath(w) }))
  const points: Pt[] = []
  for (const edge of edges) {
    if (!open.has(edge.id)) continue
    for (const p of [edge.points[0], edge.points[edge.points.length - 1]]) {
      const linked = edges.some(e => e !== edge && distanceToPolyline(p.x, p.y, e.points) <= 1e-6)
      if (!linked) points.push(p)
    }
  }
  return points
}
