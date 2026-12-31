// Local raster → editable candidate geometry. Never classify rooms from text or file names.
export type DraftOpening = { kind: 'door' | 'window'; offset: number; width: number }
export type DraftWall = {
  ax: number; ay: number; bx: number; by: number
  thickness: number
  openings: DraftOpening[]
}
export type Raster = { width: number; height: number; data: Uint8ClampedArray }
export type Hint = Pick<DraftWall, 'ax' | 'ay' | 'bx' | 'by'> & {
  cause: 'gap' | 'extension' | 'weakOpening'
}
// Keep the evidence separate. Only plain walls are eligible for submission.
export type Trace = { walls: DraftWall[]; hints: Hint[] }

type Run = { start: number; end: number } // half-open, image pixels
type Band = { center: number; thickness: number; spans: Run[] }

export const MAX_WALLS = 100
export const MAX_PIXELS = 4_000_000

export function tracePlan({ width, height, data }: Raster, scale: number, cutoff = 100, precision: 'cm' | 'measure' = 'cm'): Trace {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 2 || height < 2 ||
    width > 2400 || height > 2400 || width * height > MAX_PIXELS || data.length !== width * height * 4) {
    throw new Error('图像尺寸无效，请裁剪后重试。')
  }
  if (!Number.isFinite(scale) || scale < 0.05 || scale > 10 || !Number.isFinite(cutoff) || cutoff < 30 || cutoff > 180) {
    throw new Error('比例或识别阈值不合适，请重新定标。')
  }

  const gray = new Uint8Array(width * height)
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    const light = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8
    gray[i] = 255 - (255 - light) * data[p + 3] / 255
  }
  const px = (cm: number) => Math.max(1, Math.round(cm / scale))
  // Do not quantise each wall before fitting scale to known fixture
  // coordinates. The editable draft always uses integer centimetres.
  const cm = (pixels: number) => precision === 'measure' ? pixels * scale : Math.round(pixels * scale)

  // Detect thick bands supported by multiple long runs. Perpendicular walls, text,
  // dimension lines and furniture strokes generally have too little support.
  function bands(horizontal: boolean): Band[] {
    const outer = horizontal ? height : width
    const inner = horizontal ? width : height
    const stride = horizontal ? 1 : width
    const support = Math.max(12, px(30))
    const required = Math.max(25, px(52))
    const trace: Band[] = []
    const runs = (index: number, min: number, depth = 1): Run[] => {
      const spans: Run[] = []
      let start = 0
      for (let u = 0, at = horizontal ? index * width : index; u <= inner; u++, at += stride) {
        if (u < inner) {
          if (depth === 1) {
            if (gray[at] < cutoff) continue
          } else {
            // A centre pixel may be text, a scale tick or a dimension
            // line. Only solid cross sections belong to the wall.
            const across = horizontal ? width : 1
            let solid = 0
            for (let j = 0; j < depth; j++) if (gray[at + j * across] < cutoff) solid++
            // A thinner partition can share an axis with an exterior
            // wall. Use the median across the band, not its thickest run.
            if (2 * solid > depth) continue
          }
        }
        if (u - start >= min) spans.push({ start, end: u })
        start = u + 1
      }
      return spans
    }
    let start = 0
    for (let v = 0; v <= outer; v++) {
      if (v < outer && runs(v, support).reduce((s, r) => s + r.end - r.start, 0) >= required) continue
      const thickness = v - start
      if (thickness >= Math.max(2, px(4)) && thickness <= px(42)) {
        const center = Math.round((start + v) / 2)
        const spans = runs(start, Math.max(2, px(8)), thickness)
        if (spans.length) trace.push({ center, thickness, spans })
      }
      start = v + 1
    }
    if (trace.length > MAX_WALLS) throw new Error('线条太密，请裁剪到单个楼层。')
    return trace
  }

  const hs = bands(true), vs = bands(false)
  const walls: DraftWall[] = []
  const hints: Hint[] = []
  // Some plan exports use a thin amber line for doors and thicker
  // blue lines for windows. A single colour cannot establish that legend.
  const warm = new Map<DraftOpening, number>()
  const cool = new Map<DraftOpening, number>()

  function extract(line: Band, cross: Band[], horizontal: boolean) {
    const { center, thickness, spans } = line
    // The perpendicular line may itself contain a window at the junction.
    const joints = cross.filter(v => v.spans[0].start - px(150) <= center &&
      v.spans[v.spans.length - 1].end + px(150) >= center)
    function nearest(at: number) {
      return joints.find(j => Math.abs(j.center - at) <= j.thickness / 2 + px(6))?.center
    }

    // A window contains parallel strokes through a gap. A door typically has
    // a perpendicular leaf. A blank span remains ambiguous and is reported.
    const value = (u: number, v: number) => {
      const x = horizontal ? u : v, y = horizontal ? v : u
      return x < 0 || x >= width || y < 0 || y >= height ? 255 : gray[y * width + x]
    }
    function opening(a: number, b: number): { kind: DraftOpening['kind']; weak: boolean; amber?: number; blue?: number } | undefined {
      const n = b - a
      let strokes = 0, amber = 0, blue = 0
      for (let v = -Math.ceil(thickness / 2); v <= thickness / 2; v++) {
        let marked = 0, orangeInk = 0, blueInk = 0
        for (let u = a; u < b; u++) {
          if (value(u, center + v) >= 184) continue
          marked++
          const p = 4 * (horizontal ? (center + v) * width + u : u * width + center + v)
          const r = data[p], g = data[p + 1], z = data[p + 2]
          if (r - g >= 28 && g - z >= 22 && r - z >= 75) orangeInk++
          if (z - g >= 24 && g - r >= 24 && z - r >= 75) blueInk++
        }
        if (marked > n * 0.7) strokes++
        if (orangeInk > n * 0.7) amber++
        if (blueInk > n * 0.7) blue++
      }
      if (strokes) return { kind: 'window', weak: strokes < 2, amber, blue }
      for (const edge of [a, b]) for (const sign of [-1, 1]) {
        for (let u = edge - 2; u <= edge + 2; u++) {
          let marked = 0
          for (let v = Math.ceil(n * 0.12); v < n * 0.85; v++) if (value(u, center + sign * v) < 184) marked++
          if (marked > n * 0.53) strokes++
          if (strokes >= 2) return { kind: 'door', weak: false }
        }
      }
      if (strokes) return { kind: 'door', weak: true }
    }

    function segment(lo: number, hi: number) {
      const c = cm(center)
      return { ax: horizontal ? lo : c, ay: horizontal ? c : lo, bx: horizontal ? hi : c, by: horizontal ? c : hi }
    }

    let start = 0
    const holes: DraftOpening[] = []
    for (let i = 0; i < spans.length; i++) {
      const a = spans[i]
      if (i === start) a.start = nearest(a.start) ?? a.start
      const b = spans[i + 1]
      const gap = b ? cm(b.start - a.end) : Infinity
      // Two outer corners facing one another may be independent plans. Don't
      // invent an opening that joins the two buildings.
      if (b && gap <= 420 && (nearest(a.end) === undefined || nearest(b.start) === undefined ||
          nearest(a.end) === nearest(b.start))) {
        if (gap >= 30) {
          const match = opening(a.end, b.start)
          if (match) {
            const hole = { kind: match.kind, offset: cm(a.end) - cm(spans[start].start), width: cm(b.start) - cm(a.end) }
            holes.push(hole)
            if (match.amber && match.amber >= 2 && match.amber <= thickness * 0.45 && !match.blue) warm.set(hole, match.amber)
            if (match.blue && match.blue >= 2 && !match.amber) cool.set(hole, match.blue)
          }
          if (!match || match.weak) {
            hints.push({ ...segment(cm(a.end), cm(b.start)), cause: match ? 'weakOpening' : 'gap' })
            if (hints.length > 500) throw new Error('间断过多，请遮盖干扰区域或先裁剪图纸。')
          }
        }
        continue
      }
      const lo = cm(spans[start].start), hi = cm(nearest(a.end) ?? a.end)
      if (hi - lo >= 48) {
        walls.push({
          ...segment(lo, hi),
          thickness: cm(thickness), openings: [...holes],
        })
        if (walls.length > MAX_WALLS) throw new Error('候选墙体超过 100 面，请裁剪为单层。')
      }
      start = i + 1
      holes.length = 0
    }
  }

  for (const h of hs) extract(h, vs, true)
  for (const v of vs) extract(v, hs, false)
  const openings = walls.flatMap(w => w.openings)
  const windowStroke = Math.max(0, ...openings.map(o => cool.get(o) ?? 0))
  for (const o of openings) {
    const stroke = warm.get(o)
    if (stroke && windowStroke >= stroke * 1.4) o.kind = 'door'
  }
  // A doorway terminating right at a corner can erase the last piece of a
  // separator. Only extend a dangling wall to a matching *end* of another
  // wall. Flag the result for review instead of inferring more partitions.
  for (const w of walls) {
    if (walls.some(o => o !== w && o.ax <= w.bx && w.bx <= o.bx && o.ay <= w.by && w.by <= o.by)) continue
    const horizontal = w.ay === w.by
    const ends = walls.filter(o => o !== w && (horizontal
      ? o.ax === o.bx && (o.ay === w.ay || o.by === w.ay)
      : o.ay === o.by && (o.ax === w.ax || o.bx === w.ax)))
      .map(o => horizontal ? o.ax - w.bx : o.ay - w.by)
      .filter(d => d > 0 && d <= 150)
    if (ends.length === 1) {
      const ax = w.bx, ay = w.by
      if (horizontal) w.bx += ends[0]
      else w.by += ends[0]
      hints.push({ ax, ay, bx: w.bx, by: w.by, cause: 'extension' })
    }
  }
  return { walls, hints }
}

export type ReviewMark = Pick<Hint, 'ax' | 'ay' | 'bx' | 'by'> & {
  cause: Hint['cause'] | 'loose'
  index: number
}

// Re-associate source-image evidence by position on each edit, independent
// of wall ordering. Removed floors, gaps filled by the user and adjusted
// openings should not leave a stale pointer on a different wall.
export function reviewMarks({ walls, hints }: Trace): ReviewMark[] {
  const marks: ReviewMark[] = []
  for (const hint of hints) {
    const index = walls.findIndex(w => w.ax <= hint.ax && w.ay <= hint.ay && w.bx >= hint.bx && w.by >= hint.by)
    if (index === -1) continue
    const w = walls[index]
    const lo = hint.ax - w.ax + hint.ay - w.ay, hi = hint.bx - w.ax + hint.by - w.ay
    if (hint.cause === 'weakOpening' && !w.openings.some(o => o.offset === lo && o.offset + o.width === hi)) continue
    if (hint.cause === 'gap' && w.openings.some(o => o.offset <= lo && o.offset + o.width >= hi)) continue
    marks.push({ ...hint, index })
  }
  walls.forEach((w, index) => {
    for (const [x, y] of [[w.ax, w.ay], [w.bx, w.by]]) {
      if (!walls.some((o, j) => j !== index && o.ax <= x && x <= o.bx && o.ay <= y && y <= o.by)) {
        marks.push({ ax: x, ay: y, bx: x, by: y, cause: 'loose', index })
      }
    }
  })
  return marks
}

export function components(walls: DraftWall[]) {
  const remaining = new Set(walls)
  const result: DraftWall[][] = []
  for (const first of remaining) {
    const group = [first]
    remaining.delete(first)
    for (const w of group) for (const other of remaining) {
      if (w.ax <= other.bx && other.ax <= w.bx && w.ay <= other.by && other.ay <= w.by) {
        remaining.delete(other)
        group.push(other)
      }
    }
    result.push(group)
  }
  return result
}

export function checkDraft(walls: DraftWall[]): string {
  if (walls.length < 4 || walls.length > MAX_WALLS) return '需要 4 至 100 面正交直墙，请调整阈值或补画。'
  if (walls.reduce((n, w) => n + w.openings.length, 0) > 150) return '门窗总数不能超过 150 个。'
  for (const [i, w] of walls.entries()) {
    const { ax, ay, bx, by, thickness, openings } = w
    const label = '第 ' + (i + 1) + ' 面墙'
    if ([ax, ay, bx, by, thickness].some(x => !Number.isInteger(x) || x < 0 || x > 5000) ||
      thickness < 1 || thickness > 100) return label + '的坐标或厚度超出范围。'
    if (!(ax === bx && ay < by || ay === by && ax < bx)) return label + '需要从左往右或从上往下绘制。'
    const len = bx - ax + by - ay
    let last = 0
    if (openings.length > 20) return label + '的开口超过 20 个。'
    for (const hole of [...openings].sort((a, b) => a.offset - b.offset)) {
      if (!Number.isInteger(hole.offset) || !Number.isInteger(hole.width) || hole.offset < last ||
        hole.width <= 0 || hole.offset + hole.width > len) return label + '的开口超出墙长或互相重叠。'
      last = hole.offset + hole.width
    }
    for (const [x, y] of [[ax, ay], [bx, by]]) {
      if (!walls.some((other, j) => i !== j && other.ax <= x && x <= other.bx && other.ay <= y && y <= other.by)) {
        return label + '有悬空端点，请连接到相邻墙或移除。'
      }
    }
    if (walls.some((o, j) => i !== j && (ax === bx && ax === o.ax && ax === o.bx && ay < o.by && by > o.ay ||
        ay === by && ay === o.ay && ay === o.by && ax < o.bx && bx > o.ax))) return label + '与另一面墙重叠。'
  }
  if (components(walls).length > 1) return '图中存在多组独立墙体。请先选择其中一组，或修正连接。'
  return ''
}

export type DetectedFurniture = {
  name: string
  typeKey: 'bed' | 'sofa' | 'desk' | 'table' | 'wardrobe'
  x: number
  y: number
  widthCm: number
  heightCm: number
  rotation: number
}

/**
 * 本地家具图像识别：剔除已识别的墙体与门窗带后，在户型边界内对深色线条聚类，
 * 根据尺寸与长宽比推断床、沙发、书桌、茶几、衣柜候选位置（纯本地计算，不上传图片）。
 */
export function detectFurnitureBlobs(
  { width, height, data }: Raster,
  walls: DraftWall[],
  scale: number,
  cutoff = 100,
): DetectedFurniture[] {
  if (!walls.length || !Number.isFinite(scale) || scale <= 0) return []
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const w of walls) {
    if (w.ax < minX) minX = w.ax
    if (w.ay < minY) minY = w.ay
    if (w.bx > maxX) maxX = w.bx
    if (w.by > maxY) maxY = w.by
  }
  if (!Number.isFinite(minX) || maxX - minX < 60 || maxY - minY < 60) return []

  const cellCm = 6
  const cols = Math.min(400, Math.max(1, Math.ceil((maxX - minX) / cellCm)))
  const rows = Math.min(400, Math.max(1, Math.ceil((maxY - minY) / cellCm)))
  const grid = new Uint8Array(cols * rows)
  const darkLimit = Math.min(220, cutoff + 55)

  const nearWall = (cx: number, cy: number): boolean => {
    for (const w of walls) {
      const margin = Math.max(14, w.thickness / 2 + 10)
      if (w.ax === w.bx) {
        if (Math.abs(cx - w.ax) <= margin && cy >= w.ay - margin && cy <= w.by + margin) return true
      } else {
        if (Math.abs(cy - w.ay) <= margin && cx >= w.ax - margin && cx <= w.bx + margin) return true
      }
    }
    return false
  }

  for (let r = 0; r < rows; r++) {
    const cy = minY + (r + 0.5) * cellCm
    const py = Math.round(cy / scale)
    if (py < 0 || py >= height) continue
    for (let c = 0; c < cols; c++) {
      const cx = minX + (c + 0.5) * cellCm
      const px = Math.round(cx / scale)
      if (px < 0 || px >= width) continue
      if (nearWall(cx, cy)) continue
      const p = (py * width + px) * 4
      const light = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8
      const g = 255 - (255 - light) * data[p + 3] / 255
      if (g < darkLimit) grid[r * cols + c] = 1
    }
  }

  const visited = new Uint8Array(cols * rows)
  const out: DetectedFurniture[] = []
  const counts: Record<string, number> = {}
  const queue: number[] = []

  for (let idx = 0; idx < grid.length; idx++) {
    if (!grid[idx] || visited[idx]) continue
    visited[idx] = 1
    queue.length = 0
    queue.push(idx)
    let head = 0
    let cMin = cols, cMax = 0, rMin = rows, rMax = 0
    let cells = 0
    while (head < queue.length) {
      const cur = queue[head++]
      const cr = Math.floor(cur / cols)
      const cc = cur % cols
      cells++
      if (cc < cMin) cMin = cc
      if (cc > cMax) cMax = cc
      if (cr < rMin) rMin = cr
      if (cr > rMax) rMax = cr
      for (const [dr, dc] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
        const nr = cr + dr, nc = cc + dc
        if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) continue
        const nIdx = nr * cols + nc
        if (grid[nIdx] && !visited[nIdx]) {
          visited[nIdx] = 1
          queue.push(nIdx)
        }
      }
    }
    const wCm = (cMax - cMin + 1) * cellCm
    const hCm = (rMax - rMin + 1) * cellCm
    const longSide = Math.max(wCm, hCm)
    const shortSide = Math.min(wCm, hCm)
    if (cells < 5 || longSide < 55 || shortSide < 35 || longSide > 300 || shortSide > 260) continue

    let typeKey: DetectedFurniture['typeKey'] = 'table'
    let label = '识别茶几'
    if (longSide >= 165 && shortSide >= 135) {
      typeKey = 'bed'
      label = '识别双人床'
    } else if (longSide >= 155 && shortSide >= 60 && shortSide <= 115) {
      typeKey = 'sofa'
      label = '识别沙发'
    } else if (longSide >= 115 && shortSide >= 45 && shortSide <= 75) {
      typeKey = 'desk'
      label = '识别书桌'
    } else if (longSide >= 110 && shortSide < 55) {
      typeKey = 'wardrobe'
      label = '识别衣柜'
    }
    counts[typeKey] = (counts[typeKey] ?? 0) + 1
    const suffix = counts[typeKey] > 1 ? ` ${counts[typeKey]}` : ''
    const x = Math.round(minX + ((cMin + cMax + 1) / 2) * cellCm)
    const y = Math.round(minY + ((rMin + rMax + 1) / 2) * cellCm)
    const rotation = hCm > wCm ? 90 : 0
    out.push({ name: label + suffix, typeKey, x, y, widthCm: wCm, heightCm: hCm, rotation })
    if (out.length >= 40) break
  }
  return out
}

