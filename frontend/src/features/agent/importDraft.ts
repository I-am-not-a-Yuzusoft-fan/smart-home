import type { Draft, ImportItem, RoomHint } from './client.ts'
import { type DraftWall, checkDraft } from './trace.ts'
import { compareGeometry, edges, repair, type Visual } from './vision.ts'

type Row = Record<string, unknown>
function record(x: unknown): Row {
  if (!x || typeof x !== 'object' || Array.isArray(x)) throw Error('文件中有格式不正确的记录。')
  return x as Row
}
function rows(x: unknown, limit: number) {
  if (!Array.isArray(x) || x.length > limit) throw Error('请检查列表格式，每批最多 ' + limit + ' 条。')
  return x.map(record)
}
function number(x: unknown) {
  if (typeof x !== 'number' || !Number.isFinite(x)) throw Error('坐标和尺寸必须是数字。')
  return x
}
function label(x: unknown) {
  if (typeof x !== 'string' || !x.trim()) throw Error('名称或类型不完整。')
  return x.trim()
}

export function readBundle(text: string) {
  if (text.length > 524288) throw Error('JSON 文件不能超过 512 KB。')
  const data = record(JSON.parse(text.replace(/^\uFEFF/, '')))
  if (data.unit !== undefined && data.unit !== 'cm') throw Error('仅接受厘米坐标。')
  if (
    (data.format !== undefined && data.format !== 'smart-home-layout-1') ||
    (data.version !== undefined && data.version !== 1)
  )
    throw Error('不支持该户型格式或版本。')
  if (data.items !== undefined && data.objects !== undefined) throw Error('请只提供一份物品列表。')
  // Project an explicit schema. Never spread user fields into API calls.
  const items: ImportItem[] = rows(data.items ?? data.objects ?? [], 100).map((i) => ({
    name: label(i.name),
    typeKey: label(i.typeKey),
    x: number(i.x),
    y: number(i.y),
    rotation: number(i.rotation ?? 0),
    roomName: i.roomName ? label(i.roomName) : undefined,
    roomHash: i.roomHash ? label(i.roomHash) : undefined,
  }))
  const rooms: RoomHint[] = rows(data.rooms ?? [], 64).map((r) => ({
    hash: label(r.hash),
    name: label(r.name),
    kind: label(r.kind ?? 'living'),
  }))
  const holes = rows(data.openings ?? [], 150)
  const references = new Set<string>()
  const linework = rows(data.walls ?? [], 100).map((w) => {
    const ax = number(w.ax),
      ay = number(w.ay),
      bx = number(w.bx),
      by = number(w.by)
    if (w.arcExtent || (ax !== bx && ay !== by)) throw Error('暂不支持弧墙或斜墙，请使用正交户型。')
    const length = Math.abs(bx - ax) + Math.abs(by - ay)
    if (w.key) {
      const key = label(w.key)
      if (references.has(key)) throw Error('墙标识重复。')
      references.add(key)
    }
    const openings = [...rows(w.openings ?? [], 20), ...holes.filter((o) => w.key && o.wall === w.key)].map((o) => {
      if (o.kind !== 'door' && o.kind !== 'window') throw Error('未知门窗类型。')
      const width = number(o.width),
        off = number(o.offset)
      return {
        kind: o.kind as 'door' | 'window',
        width,
        offset: ax > bx || ay > by ? length - off - width : off,
        height: o.height === undefined ? undefined : number(o.height),
        sill: o.sill === undefined ? undefined : number(o.sill),
      }
    })
    return {
      ax: Math.min(ax, bx),
      ay: Math.min(ay, by),
      bx: Math.max(ax, bx),
      by: Math.max(ay, by),
      thickness: number(w.thickness ?? 10),
      openings,
    }
  })
  if (holes.some((o) => !references.has(label(o.wall)))) throw Error('门窗引用了不存在的墙。')
  if (!linework.length && !items.length) throw Error('请选择含墙体或物品的户型 JSON。')
  const { walls, count } = repair(linework)
  if (walls.length && checkDraft(walls)) throw Error(checkDraft(walls))
  return { walls, items, rooms, repairs: count }
}
type Bundle = ReturnType<typeof readBundle>

// Width in prompts is always the whole outside span, never the pixel width.
export function widthFrom(text: string) {
  const m = text.match(
    /(?:总宽|外墙宽|全宽|宽度|宽)\s*(?:为|是|约|=|：|:)?\s*(\d+(?:\.\d+)?)\s*(厘米|公分|cm|米|m)?/i,
  )
  if (!m) return
  const n = Number(m[1]) * (m[2] === '米' || m[2]?.toLowerCase() === 'm' ? 100 : 1)
  if (n < 50 || n > 5000) throw Error('请提供 50 至 5000 厘米之间的户型总宽。')
  return Math.round(n)
}

export const wallTypes = new Set(['curtain', 'smart_window', 'light_strip', 'smart_lock'])
function align(items: ImportItem[], visual: Visual) {
  const anchors = items.filter((i) => wallTypes.has(i.typeKey))
  const { left, top } = visual.bounds
  const candidates = [
    [0, 0],
    [left, top],
  ]
  function cost([dx, dy]: number[]) {
    return anchors.reduce(
      (s, i) =>
        s +
        Math.min(
          ...visual.walls.map((w) => {
            const x = i.x - dx,
              y = i.y - dy
            return Math.hypot(Math.max(w.ax - x, 0, x - w.bx), Math.max(w.ay - y, 0, y - w.by))
          }),
        ),
      0,
    )
  }
  const shifted = anchors.length >= 2 && cost(candidates[1]) + 10 < cost(candidates[0])
  return {
    items: shifted ? items.map((i) => ({ ...i, x: i.x - left, y: i.y - top })) : items,
    notice: shifted ? '已按挂墙物品对齐图纸白边，坐标减去 (' + left + ', ' + top + ') 厘米。' : '',
  }
}

export function combine(version: number, bundle?: Bundle, visual?: Visual) {
  const jsonPlan = !!bundle?.walls.length
  if (visual && bundle && jsonPlan && !compareGeometry(bundle.walls, visual.walls))
    throw Error('图片与 JSON 墙线不一致。请核对文件，或单独导入其中一份。')
  const walls: DraftWall[] = jsonPlan ? bundle!.walls : (visual?.walls ?? [])
  const input = bundle?.items ?? []
  const { items, notice } = visual && !jsonPlan ? align(input, visual) : { items: input, notice: '' }
  // Simple exports sometimes carry only object names. Source labels win.
  // The server groups by geometry and discards conflicting hints in a room.
  let inferred = false
  const placements = items.map((item) => {
    if (!walls.length || item.roomName || bundle?.rooms.length) return item
    const prefix = item.name.match(/^(主卧|次卧|卧室|客厅|书房|厨房|餐厅|卫生间|浴室|阳台|儿童房|走廊|玄关)/)
    if (!prefix) return item
    inferred = true
    return { ...item, roomName: prefix[1] }
  })
  const draft: Draft = {
    automatic: true,
    version,
    walls,
    items: placements,
    rooms: walls.length ? bundle?.rooms : undefined,
    append: !walls.length,
  }
  const repairs = (visual?.repairs ?? 0) + (bundle?.repairs ?? 0)
  const summary = [
    visual?.hints ? visual.hints + ' 处线索需核对。' : '',
    visual && jsonPlan ? '墙线匹配，采用 JSON 的精确墙体和门窗。' : '',
    inferred ? '已参考物品名称推断房间名，请核对。' : '',
    notice,
    repairs ? '修复 ' + repairs + ' 处端点。' : '',
  ]
    .filter(Boolean)
    .join(' ')
  return { draft, summary }
}

export function bundleWidth(bundle?: Bundle) {
  return bundle?.walls.length ? edges(bundle.walls).width : undefined
}
