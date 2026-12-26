import { useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { transformSelection, type Item, type ItemType, type Plan, type PlanSelection, type SelectionAction } from '../../api/client.ts'
import { bounds, changeSelection, countOf, emptySelection, itemPath, rectangle, selectRegion, validPolygon, wallPath } from './selection.ts'
import { checkItemPlacementCollision } from './collision.ts'
import type { Pt } from './geometry.ts'

type Tool = 'box' | 'polygon' | 'zoom' | 'copy' | 'move'
type Props = {
  plan: Plan
  items: Item[]
  types: Map<string, ItemType>
  active: boolean
  busy: boolean
  scale: number
  singleWall: string | null
  singleItem: string | null
  clearSingle: () => void
  stopDrawing: () => void
  save: (saving: boolean) => void
  load: () => Promise<void>
  zoom: (points: Pt[]) => void
  fit: () => void
}

export function usePlanTools(props: Props) {
  const { plan, items, types, scale, singleWall, singleItem, active, busy } = props
  const [tool, setTool] = useState<Tool | null>(null)
  const [group, setGroup] = useState(emptySelection)
  const [clipboard, setClipboard] = useState(emptySelection)
  const [vertices, setVertices] = useState<Pt[]>([])
  const [cursor, setCursor] = useState<Pt | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [flashing, setFlashing] = useState(false)
  const [angle, setAngle] = useState('90')
  const inFlight = useRef(false)
  const selected = useMemo(() => singleWall ? { wallIds: [singleWall], itemIds: [] }
    : singleItem ? { wallIds: [], itemIds: [singleItem] } : group, [singleWall, singleItem, group])
  const count = countOf(selected)
  const source = tool === 'copy' ? clipboard : selected
  const geometry = useMemo(() => {
    const wallIds = new Set(source.wallIds), itemIds = new Set(source.itemIds)
    const walls = plan.walls.filter(w => wallIds.has(w.id))
    const objects = items.filter(i => itemIds.has(i.id) || (i.wallId && wallIds.has(i.wallId)))
    const points = walls.flatMap(wallPath).concat(objects.flatMap(i => itemPath(i, types.get(i.typeKey))))
    const center = bounds(points)
    // 单墙绕弦中点转，单件物品绕自身中心转。
    if (walls.length === 1 && !source.itemIds.length) {
      center.x = (walls[0].ax + walls[0].bx) / 2
      center.y = (walls[0].ay + walls[0].by) / 2
    }
    return { walls, objects, points, center, wallIds, itemIds }
  }, [source, plan.walls, items, types])
  const placing = tool === 'move' || tool === 'copy'
  const delta = placing && cursor ? {
    x: Math.round(cursor.x - geometry.center.x), y: Math.round(cursor.y - geometry.center.y),
  } : null
  // 剪贴板只持有当前户型的对象引用，原件删除或撤销创建后不再显示无效预览。
  const hasCopy = useMemo(() => {
    if (!countOf(clipboard)) return false
    const wallIds = new Set(plan.walls.map(w => w.id))
    const itemIds = new Set(items.map(i => i.id))
    return clipboard.wallIds.every(id => wallIds.has(id)) && clipboard.itemIds.every(id => itemIds.has(id))
  }, [clipboard, plan.walls, items])
  const problems = useMemo(() => new Set(plan.openWallIds), [plan.openWallIds])

  function cancel() {
    setTool(null)
    setVertices([])
    setCursor(null)
    setConfirmDelete(false)
  }

  function clear() {
    cancel()
    setGroup(emptySelection)
    setFlashing(false)
  }

  useEffect(() => { if (!active) clear() }, [active])
  useEffect(() => { if (singleWall || singleItem) setGroup(emptySelection) }, [singleWall, singleItem])
  useEffect(() => { setFlashing(false) }, [plan.walls])
  useEffect(() => {
    if (!flashing) return
    const id = window.setTimeout(() => setFlashing(false), 4200)
    return () => window.clearTimeout(id)
  }, [flashing])

  function select(next: PlanSelection) {
    props.clearSingle()
    setGroup(next)
  }

  function toggle(id: string, item: boolean) {
    select(changeSelection(selected, item ? { wallIds: [], itemIds: [id] } : { wallIds: [id], itemIds: [] }, true))
  }

  function begin(next: Tool) {
    if (busy) return
    cancel()
    if (next === tool && !placing) return
    if (next === 'copy' && !hasCopy) return
    if (next === 'move' && !count) return
    props.stopDrawing()
    select(selected)
    setTool(next)
  }

  function copy(place: boolean) {
    if (!count || busy) return
    setClipboard(selected)
    if (place) {
      props.stopDrawing()
      select(selected)
      cancel()
      setTool('copy')
    } else toast.success('已复制 ' + count + ' 个对象，按 Ctrl/Cmd + V 指定落点')
  }

  function zoomSelection() {
    if (tool === 'polygon' && vertices.length >= 3) {
      if (!validPolygon(vertices)) { toast.warning('请圈出有效区域，边界不能交叉'); return }
      select(selectRegion(vertices, true, plan.walls, items, types))
      props.zoom(vertices)
    } else if (geometry.points.length) {
      select(selected)
      props.zoom(geometry.points)
    } else props.fit()
    cancel()
  }

  function finishRegion(ring: Pt[], add: boolean, crossing: boolean) {
    if (!validPolygon(ring)) {
      toast.warning('请圈出有效区域，边界不能交叉')
      return
    }
    if (tool === 'zoom') props.zoom(ring)
    else {
      const hits = selectRegion(ring, crossing, plan.walls, items, types)
      select(add ? changeSelection(selected, hits) : hits)
      if (!countOf(hits)) toast.message('没有选中对象，可从右向左拖动选中相交对象')
    }
    cancel()
  }

  async function apply(action: SelectionAction, offset: Pt = geometry.center, degrees = 0, force = false) {
    if (inFlight.current || busy || !active || !countOf(source) || (action === 'copy' && !hasCopy)) return
    if (action === 'rotate' && (!Number.isFinite(degrees) || !degrees || Math.abs(degrees) >= 360)) {
      toast.warning('请输入非零且小于 360° 的旋转角度')
      return
    }
    if (action !== 'delete' && geometry.objects.some(i => i.wallId && !geometry.wallIds.has(i.wallId))) {
      toast.warning('挂墙物品需要与所在的墙一起选择')
      return
    }
    if (action === 'move' || action === 'copy') {
      if (!offset.x && !offset.y) { toast.warning('请指定不同的落点'); return }
      if (!force) {
        const otherItems = action === 'copy' ? items : items.filter(i => !geometry.itemIds.has(i.id))
        const walls = action === 'copy' ? plan.walls : plan.walls.filter(w => !geometry.wallIds.has(w.id))
        for (const item of geometry.objects) {
          if (item.wallId) continue
          const check = checkItemPlacementCollision({
            id: action === 'copy' ? undefined : item.id, typeKey: item.typeKey, rotation: item.rotation,
            x: item.x + offset.x, y: item.y + offset.y,
          }, otherItems, walls, plan.openings, types)
          if (!check.ok) { toast.warning(check.reason + '，按住 Alt 可强制放置'); return }
        }
      }
    }
    inFlight.current = true
    props.save(true)
    try {
      const next = await transformSelection({ ...source, action, version: plan.version, x: offset.x, y: offset.y, degrees })
      cancel()
      select(next)
      await props.load()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '编辑未完成')
    } finally {
      inFlight.current = false
      props.save(false)
    }
  }

  function down(p: Pt, e: MouseEvent) {
    if (!tool) return false
    if (e.button !== 0) { cancel(); return true }
    if (placing) {
      const delta = { x: Math.round(p.x - geometry.center.x), y: Math.round(p.y - geometry.center.y) }
      void apply(tool, delta, 0, e.altKey)
    } else if (tool === 'polygon') {
      const near = (a: Pt) => Math.hypot(p.x - a.x, p.y - a.y) * scale < 7
      if (vertices.length >= 3 && (near(vertices[0]) || e.detail > 1 && near(vertices[vertices.length - 1]))) {
        finishRegion(vertices, e.shiftKey, true)
      } else if (!vertices.length || !near(vertices[vertices.length - 1])) {
        setVertices([...vertices, p])
      }
    } else setVertices([p])
    setCursor(p)
    return true
  }

  function up(p: Pt, e: MouseEvent) {
    if ((tool !== 'zoom' && tool !== 'box') || !vertices.length) return
    const a = vertices[0]
    if (Math.min(Math.abs(p.x - a.x), Math.abs(p.y - a.y)) * scale < 4) {
      setVertices([])
      return
    }
    finishRegion(rectangle(a, p), e.shiftKey, p.x < a.x)
  }

  function key(e: KeyboardEvent) {
    if (!active || busy || e.altKey) return false
    const k = e.key.toLowerCase()
    const mod = e.metaKey || e.ctrlKey
    if (mod && k === 'a') {
      cancel()
      props.stopDrawing()
      select({ wallIds: plan.walls.map(w => w.id), itemIds: items.map(i => i.id) })
    } else if (mod && k === 'c' && count && !window.getSelection()?.toString()) copy(false)
    else if (mod && k === 'v' && hasCopy) begin('copy')
    else if (mod && k === 'd' && count) copy(true)
    else if (mod) return false
    else if (k === 'b') begin('box')
    else if (k === 'p') begin('polygon')
    else if (k === 'z') begin('zoom')
    else if (k === 'f') zoomSelection()
    else if (k === 'm' && count) begin('move')
    else if (k === 'r' && count && !tool) {
      if (!e.repeat) void apply('rotate', geometry.center, Number(angle) * (e.shiftKey ? -1 : 1))
    } else if (k === 'enter' && tool === 'polygon' && vertices.length >= 3) finishRegion(vertices, e.shiftKey, true)
    else if (k === 'backspace' && tool === 'polygon') setVertices(vertices.slice(0, -1))
    else if ((k === 'delete' || k === 'backspace') && tool) cancel()
    else if ((k === 'delete' || k === 'backspace') && countOf(group)) setConfirmDelete(true)
    else return false
    return true
  }

  return {
    tool, count, selected, geometry, confirmDelete, setConfirmDelete, angle, setAngle, placing, delta,
    vertices, cursor, problems, flashing, setFlashing, hasCopy,
    cancel, clear, toggle, begin, copy, zoomSelection, apply, down, up, key,
    move: (p: Pt) => { if (tool) setCursor(p) },
    finishPolygon: () => finishRegion(vertices, false, true),
  }
}

export type PlanTools = ReturnType<typeof usePlanTools>
