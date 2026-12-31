import { checkDraft, tracePlan, type DraftWall, type Raster } from './trace.ts'

export function edges(walls: DraftWall[]) {
  const left = Math.min(...walls.map((w) => w.ax)),
    top = Math.min(...walls.map((w) => w.ay))
  return {
    left,
    top,
    width: Math.max(...walls.map((w) => w.bx)) - left,
    height: Math.max(...walls.map((w) => w.by)) - top,
  }
}

// Snap only short, unambiguous overshoots and gaps. Preserve the absolute
// location of openings when the leading endpoint moves.
export function repair(input: DraftWall[], tolerance = 6) {
  let count = 0
  const walls = input.map((w) => ({ ...w, openings: w.openings.map((o) => ({ ...o })) }))
  for (const w of walls) {
    const flat = w.ay === w.by
    for (const side of ['a', 'b'] as const) {
      const x = side === 'a' ? w.ax : w.bx,
        y = side === 'a' ? w.ay : w.by
      if (walls.some((o) => o !== w && o.ax <= x && x <= o.bx && o.ay <= y && y <= o.by)) continue
      const candidates = new Set(
        walls
          .filter((o) =>
            flat
              ? o.ax === o.bx && Math.abs(o.ax - x) <= tolerance && o.ay - tolerance <= y && y <= o.by + tolerance
              : o.ay === o.by && Math.abs(o.ay - y) <= tolerance && o.ax - tolerance <= x && x <= o.bx + tolerance,
          )
          .map((o) => (flat ? o.ax - x : o.ay - y)),
      )
      if (candidates.size !== 1) continue
      const delta = [...candidates][0]
      if (!delta) continue
      if (side === 'a') {
        if (flat) w.ax += delta
        else w.ay += delta
        for (const o of w.openings) o.offset -= delta
      } else if (flat) w.bx += delta
      else w.by += delta
      count++
    }
  }
  return { walls, count }
}

export type Visual = ReturnType<typeof recognize>
type TraceProposal = {
  walls: DraftWall[]
  bounds: ReturnType<typeof edges>
  ratio: number
  cutoff: number
  repairs: number
  hints: number
  score: number
}
export function recognize(raster: Raster, widthCm: number) {
  if (!Number.isFinite(widthCm) || widthCm < 50 || widthCm > 5000)
    throw Error('请输入 50 至 5000 厘米的实际外墙总宽。')
  const proposals: TraceProposal[] = []
  for (const cutoff of [100, 70, 130, 160]) {
    try {
      let ratio = widthCm / raster.width
      const rough = tracePlan(raster, ratio, cutoff)
      const span = edges(rough.walls).width
      if (!Number.isFinite(span) || span < widthCm / 4) continue
      ratio = (ratio * widthCm) / span
      const traced = tracePlan(raster, ratio, cutoff)
      const repaired = repair(traced.walls)
      const bounds = edges(repaired.walls)
      if (!Number.isFinite(bounds.width) || Math.abs(bounds.width - widthCm) > Math.max(4, widthCm * 0.01)) continue
      const walls = repaired.walls.map((w) => ({
        ...w,
        ax: w.ax - bounds.left,
        bx: w.bx - bounds.left,
        ay: w.ay - bounds.top,
        by: w.by - bounds.top,
      }))
      if (checkDraft(walls)) continue
      const openings = walls.flatMap((w) => w.openings).length
      proposals.push({
        walls,
        bounds,
        ratio,
        cutoff,
        repairs: repaired.count,
        hints: traced.hints.length,
        score: openings * 2 - traced.hints.length * 3 - repaired.count,
      })
    } catch {
      /* other contrast bands may still yield a complete plan */
    }
  }
  // A single high-contrast pass can split a window around a printed
  // dimension. Rank agreement on wall geometry AND opening positions
  // before using completeness to break ties. A pass supports itself.
  const ranked = proposals.map(candidate => ({
    ...candidate,
    support: proposals.filter(p =>
      compareGeometry(p.walls, candidate.walls) && sameOpenings(p.walls, candidate.walls)
    ).length,
  }))
  const best = ranked.sort((a, b) => b.support - a.support || b.score - a.score)[0]
  if (!best) throw Error('未识别到可靠闭环。请检查总宽、裁剪干扰，或用聊天中的「精细描图」手动校准。')
  return best
}

// Compare both directions to detect a missing partition as well as a wrong aspect ratio.
export function compareGeometry(a: DraftWall[], b: DraftWall[]) {
  return coverage(a, b) === 1 && coverage(b, a) === 1
}

// Weight by wall length, not segment count. Splitting a wall at a T junction
// must not give a longer run any extra influence over the result.
function coverage(left: DraftWall[], right: DraftWall[]) {
  const box = edges(left), other = edges(right)
  let total = 0, matched = 0
  for (const w of left) {
    const length = w.bx - w.ax + w.by - w.ay
    for (const f of [0, 0.25, 0.5, 0.75, 1]) {
      const x = w.ax + (w.bx - w.ax) * f - box.left + other.left
      const y = w.ay + (w.by - w.ay) * f - box.top + other.top
      total += length
      if (right.some(o => (o.ax === o.bx) === (w.ax === w.bx) &&
        o.ax - 8 <= x && x <= o.bx + 8 && o.ay - 8 <= y && y <= o.by + 8)) matched += length
    }
  }
  return total ? matched / total : 0
}

// Compare the two absolute jamb positions, not a literal wall signature.
// Different thresholds can shift endpoints or split the same wall. Each
// opening must have one distinct counterpart of the same type and orientation.
function sameOpenings(a: DraftWall[], b: DraftWall[]) {
  const openings = (walls: DraftWall[]) => walls.flatMap(w => w.openings.map(o => {
    const horizontal = w.ay === w.by
    const start = (horizontal ? w.ax : w.ay) + o.offset
    return { kind: o.kind, horizontal, line: horizontal ? w.ay : w.ax, start, end: start + o.width }
  }))
  const remaining = openings(a)
  for (const o of openings(b)) {
    const matches = remaining.filter(p => p.kind === o.kind && p.horizontal === o.horizontal &&
      Math.abs(p.line - o.line) <= 3 && Math.abs(p.start - o.start) <= 3 && Math.abs(p.end - o.end) <= 3)
    if (matches.length !== 1) return false
    remaining.splice(remaining.indexOf(matches[0]), 1)
  }
  return !remaining.length
}

// Only for a faithful redraw, with no items or room identifiers to reassign.
// A model and a pixel trace are both fallible. Require cross-threshold
// agreement, a matching envelope, and most of the same walls in BOTH plans.
export function correlateWalls(model: DraftWall[], pixels: Pick<Visual, 'walls' | 'support' | 'repairs' | 'hints'>) {
  const local = pixels.walls
  if (pixels.support < 2 || pixels.repairs > 2 || pixels.hints > 2 || checkDraft(local)) return 'unclear'
  const a = edges(model), b = edges(local)
  if (Math.abs(a.width - b.width) > 6 || Math.abs(a.height - b.height) > Math.max(6, a.height * 0.03)) return 'unclear'
  if (coverage(model, local) < 0.75 || coverage(local, model) < 0.75) return 'unclear'
  const count = (walls: DraftWall[], kind: string) => walls.flatMap(w => w.openings).filter(o => o.kind === kind).length
  if (['door', 'window'].some(kind => count(local, kind) !== count(model, kind))) return 'unclear'
  return compareGeometry(model, local) && sameOpenings(model, local) ? 'match' : 'correct'
}

// Image-only scales are estimates. Work in the worker, never send the source
// or its EXIF metadata to the server. Prefer matching multiple known wall
// fixtures over the size prior. Look at both possible origins of the export.
type Anchor = { x: number; y: number; rotation: number }
export function inferredWidth(raster: Raster, anchors: Anchor[]) {
  const ratio = Math.max(0.1, Math.min(2, 1000 / raster.width))
  const rough = tracePlan(raster, ratio, 100, 'measure')
  const box = edges(rough.walls)
  if (!Number.isFinite(box.width) || box.width < 20) throw Error('没有找到可测量的墙体，请选用清晰的正交线稿。')
  const median = (ns: number[]) => ns.sort((a, b) => a - b)[Math.floor(ns.length / 2)]
  const doors = rough.walls.flatMap((w) => w.openings.filter((o) => o.kind === 'door').map((o) => o.width))
  const thick = median(rough.walls.map((w) => w.thickness))
  const prior = box.width * (doors.length ? 90 / median(doors) : 10 / thick)
  const estimated = Math.max(50, Math.min(5000, Math.round(prior / 10) * 10))
  if (anchors.length < 2) return { width: estimated, source: doors.length ? '按门宽估算' : '按墙厚估算' }
  let best = Infinity,
    width = estimated
  for (let span = Math.max(50, Math.floor(estimated * 0.5)); span <= Math.min(estimated * 1.75, 5000); span += 1) {
    const scale = span / box.width
    for (const cropped of [true, false]) {
      let error = 0
      for (const pt of anchors) {
        const x = pt.x / scale + (cropped ? box.left : 0),
          y = pt.y / scale + (cropped ? box.top : 0)
        let nearest = Infinity
        for (const w of rough.walls) {
          const dx = Math.max(w.ax - x, 0, x - w.bx),
            dy = Math.max(w.ay - y, 0, y - w.by)
          const axis = (w.ay === w.by) === (pt.rotation % 180 === 0)
          nearest = Math.min(nearest, Math.sqrt(dx * dx + dy * dy) * scale + (axis ? 0 : 8))
        }
        error += Math.min(nearest, 80)
      }
      const score = error + Math.abs(span - estimated) * 0.04
      if (score < best) {
        best = score
        width = span
      }
    }
  }
  return { width: Math.round(width / 5) * 5, source: '按挂墙点对齐估算' }
}
