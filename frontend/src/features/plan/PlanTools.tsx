import { useEffect, useRef } from 'react'
import type Konva from 'konva'
import { Circle, Group, Line } from 'react-konva'
import {
  BoxSelect, Check, ClipboardPaste, Copy, Focus, Move, Pentagon, RotateCw, Trash2, X, ZoomIn,
} from 'lucide-react'
import type { ItemType, Wall } from '../../api/client.ts'
import type { CanvasTheme } from '../../lib/useCanvasTheme.ts'
import type { Pt } from './geometry.ts'
import { ItemArtwork2D } from './itemArtwork2d.tsx'
import { looseEnds, rectangle, wallPath } from './selection.ts'
import type { PlanTools } from './usePlanTools.ts'

export function PlanToolBar({ cad, busy, width }: { cad: PlanTools; busy: boolean; width: number }) {
  const { tool, count } = cad
  const compact = width < 730
  const button = (Icon: typeof Move, label: string, title: string, click: () => void, active = false, disabled = false) => (
    <button type="button" aria-label={label} title={title} aria-pressed={active} disabled={busy || disabled}
      className="flex h-7 min-w-7 items-center justify-center gap-1 rounded-lg px-1.5 hover:bg-bg-subtle aria-pressed:bg-accent aria-pressed:text-white disabled:opacity-35"
      onClick={click}>
      <Icon className="h-3.5 w-3.5" />
      {!compact && <span>{label}</span>}
    </button>
  )
  const instruction = tool === 'box' ? '拖框选择 · 向右全包，向左相交 · Shift 追加'
    : tool === 'zoom' ? '拖框放大局部 · F 全览或聚焦选区'
    : tool === 'polygon' ? '逐点圈选 · Enter 完成 · F 圈选并放大'
    : tool === 'move' ? '移动选区 · 单击指定新中心'
    : tool === 'copy' ? '粘贴副本 · 单击指定新中心'
    : ''
  return (
    <div className="pointer-events-none absolute inset-x-2 top-2 z-20 flex flex-col items-start gap-1 text-[11px] text-text-secondary">
      <div role="toolbar" aria-label="户型绘图工具"
        className="surface-glass pointer-events-auto flex max-w-full items-center gap-0.5 overflow-x-auto whitespace-nowrap rounded-xl border p-1 shadow-sm">
        {button(BoxSelect, '框选', '矩形框选 B · 向右全包，向左相交', () => cad.begin('box'), tool === 'box')}
        {button(Pentagon, '多边形框选', '多边形框选 P · 逐点圈选', () => cad.begin('polygon'), tool === 'polygon')}
        {button(ZoomIn, '框选放大', '拖框放大 Z', () => cad.begin('zoom'), tool === 'zoom')}
        {button(Focus, '聚焦', '聚焦选区，未选中时全览 F', cad.zoomSelection)}
        <span className="mx-0.5 h-4 w-px shrink-0 bg-border-default" />
        {button(Move, '移动', '移动 M · 指定新中心', () => cad.begin('move'), tool === 'move', !count)}
        {button(RotateCw, '旋转', '按指定角度顺时针旋转 R · Shift + R 反向', () => void cad.apply('rotate', cad.geometry.center, Number(cad.angle)), false, !count || !!tool)}
        <label className="flex items-center rounded-md border border-border-default bg-bg-app pr-1">
          <input className="h-6 w-10 bg-transparent text-center font-mono outline-accent" aria-label="旋转角度" inputMode="decimal"
            value={cad.angle} onChange={e => cad.setAngle(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && count && !tool) { e.currentTarget.blur(); void cad.apply('rotate', cad.geometry.center, Number(cad.angle)) } }} />°
        </label>
        {button(Copy, '复制', '复制并指定落点 Ctrl+D · Ctrl+C 仅复制', () => cad.copy(true), false, !count)}
        {button(ClipboardPaste, '粘贴', '粘贴 Ctrl+V · 单击指定落点', () => cad.begin('copy'), tool === 'copy', !cad.hasCopy)}
        {button(Trash2, '删除选区', '删除选区 Delete', () => cad.setConfirmDelete(true), false, !count || !!tool)}
        {count > 0 && <span className="px-1.5 font-medium text-accent" aria-live="polite">已选 {count}</span>}
      </div>
      {tool && <div role="status" className="surface-glass pointer-events-auto flex max-w-full items-center gap-1.5 rounded-lg border px-2 py-1 shadow-sm">
        {instruction}
        {tool === 'polygon' && <button type="button" aria-label="完成圈选" title="完成圈选" disabled={cad.vertices.length < 3}
          className="rounded bg-accent p-1 text-white disabled:opacity-40" onClick={cad.finishPolygon}><Check size={14} /></button>}
        <button type="button" title="取消 Esc" aria-label="取消当前工具" className="rounded p-1 hover:bg-bg-subtle" onClick={cad.cancel}><X size={14} /></button>
      </div>}
    </div>
  )
}

const coords = (points: Pt[]) => points.flatMap(p => [p.x, p.y])

export function SelectionOverlay({ cad, scale, types, theme }: {
  cad: PlanTools; scale: number; types: Map<string, ItemType>; theme: CanvasTheme
}) {
  const { tool, vertices, cursor, delta, geometry } = cad
  const polygon = tool === 'polygon'
  const ring = vertices.length && cursor ? polygon ? [...vertices, cursor] : rectangle(vertices[0], cursor) : []
  const color = tool === 'zoom' ? '#9333ea' : polygon || (cursor && vertices.length && cursor.x < vertices[0].x) ? '#059669' : '#2563eb'
  return (
    <Group listening={false}>
      {!!ring.length && <Line points={coords(ring)} closed stroke={color} fill={color + '22'}
        strokeWidth={1.5 / scale} dash={[5 / scale, 4 / scale]} />}
      {polygon && vertices.map((p, i) => <Circle key={i} x={p.x} y={p.y} radius={(i ? 3 : 5) / scale}
        fill="white" stroke={color} strokeWidth={2 / scale} />)}
      {delta && <Group x={delta.x} y={delta.y} opacity={0.62}>
        {geometry.walls.map(w => <Line key={w.id} points={coords(wallPath(w))} stroke="#2563eb"
          strokeWidth={Math.max(3 / scale, w.thickness)} lineCap="round" />)}
        {geometry.objects.map(i => {
          const type = types.get(i.typeKey)
          const w = type?.defaultWidth ?? 60, d = type?.defaultDepth ?? 60
          return <Group key={i.id} x={i.x} y={i.y} rotation={i.rotation} offsetX={w/2} offsetY={d/2}>
            <ItemArtwork2D typeKey={i.typeKey} kind={i.kind} width={w} depth={d}
              liveValues={{}} isOn={false} selected hovered={false} theme={theme} />
          </Group>
        })}
      </Group>}
    </Group>
  )
}

// 重叠墙的中心线可能完全相同。给每面墙一个可单独点选的临时编号，短墙优先。
export function WallMarkers({ walls, open, viewport, size, onPick }: {
  walls: Wall[]; open: Set<string>; viewport: Pt & { scale: number }
  size: { width: number; height: number }; onPick: (id: string) => void
}) {
  const targets = walls.filter(w => open.has(w.id)).map(w => {
    const path = wallPath(w)
    const mid = (path.length - 1) / 2
    const a = path[Math.floor(mid)], b = path[Math.ceil(mid)]
    const x = viewport.x + (a.x + b.x) / 2 * viewport.scale
    const y = viewport.y + (a.y + b.y) / 2 * viewport.scale
    const length = path.slice(1).reduce((sum, p, i) => sum + Math.hypot(p.x-path[i].x, p.y-path[i].y), 0)
    return { wall: w, x, y, length }
  }).sort((a,b) => a.length - b.length)
  const used: Pt[] = []
  return <div className="pointer-events-none absolute inset-0 z-10 overflow-hidden">
    {targets.map(({ wall, x, y, length }, i) => {
      const vertical = Math.abs(wall.by-wall.ay) > Math.abs(wall.bx-wall.ax)
      const slots = [[0,-26],[0,26],[26,-26],[-26,-26],[26,26],[-26,26],[0,-54],[0,54]]
      const options = slots.map(([dx,dy]) => ({
        x: Math.min(size.width-14, Math.max(14, x + (vertical ? dy : dx))),
        y: Math.min(size.height-14, Math.max(14, y + (vertical ? dx : dy))),
      }))
      const tag = options.find(p => used.every(q => Math.hypot(p.x-q.x,p.y-q.y) > 24)) ?? options[0]
      used.push(tag)
      const label = '未围合墙 ' + (i+1) + ' · ' + (length/100).toFixed(2) + ' 米'
      return <div key={wall.id}>
        <span className="absolute h-px origin-left bg-red-600"
          style={{ left: x, top: y, width: Math.hypot(tag.x-x, tag.y-y), transform: 'rotate(' + Math.atan2(tag.y-y,tag.x-x) + 'rad)' }} />
        <button type="button" onClick={() => onPick(wall.id)} title={'选中' + label} aria-label={label}
          className="pointer-events-auto absolute flex h-[22px] min-w-[22px] -translate-x-1/2 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full border-2 border-red-600 bg-white px-1 text-[11px] font-semibold text-red-700 shadow-sm hover:bg-red-600 hover:text-white"
          style={{ left: tag.x, top: tag.y }}>{i+1}</button>
      </div>
    })}
  </div>
}

// 单独的非交互图层只在定位期间挂载，避免更改墙体材质、命中区域或设备状态。
export function WallBeacon({ walls, open, scale }: { walls: Wall[]; open: Set<string>; scale: number }) {
  const ref = useRef<Konva.Group>(null)
  useEffect(() => {
    const group = ref.current
    if (!group || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const start = performance.now()
    let frame = 0
    function pulse(t: number) {
      group?.opacity(0.53 + 0.45 * Math.cos((t - start) * 2 * Math.PI / 1050))
      frame = requestAnimationFrame(pulse)
    }
    frame = requestAnimationFrame(pulse)
    return () => cancelAnimationFrame(frame)
  }, [])
  return <Group ref={ref} listening={false}>
    {walls.filter(w => open.has(w.id)).map(w => <Line key={w.id} points={coords(wallPath(w))}
      stroke="#ef233c" strokeWidth={Math.max(4 / scale, w.thickness)} lineCap="round" lineJoin="round" />)}
    {looseEnds(walls, open).map(p => <Circle key={p.x + ',' + p.y} x={p.x} y={p.y} radius={7 / scale}
      fill="white" stroke="#e11d30" strokeWidth={3 / scale} />)}
  </Group>
}
