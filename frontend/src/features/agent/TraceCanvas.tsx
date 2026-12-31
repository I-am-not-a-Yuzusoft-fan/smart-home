import { useLayoutEffect, useRef, useState, type MouseEvent } from 'react'
import { maskBounds, type Mask, type Point } from './raster.ts'
import type { Raster, DraftWall, ReviewMark } from './trace.ts'

type Props = {
  raster: Raster; points: Point[]; walls?: DraftWall[]; selected: number; scale: number
  onPoint: (point: Point) => void; onSelect: (index: number) => void
  masks: Mask[]; masking: boolean; anchor?: Point; marks: ReviewMark[]
}

export default function TraceCanvas({ raster, points, walls, selected, scale, onPoint, onSelect,
  masks, masking, anchor, marks }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null)
  // Focus scrolling can move the mouse out of the SVG between End and
  // Enter. A keyboard-selected corner must survive passive pointer events.
  const [keyboardPoint, setKeyboardPoint] = useState<Point>()
  const [hover, setHover] = useState<Point>()
  const pointer = keyboardPoint ?? hover
  useLayoutEffect(() => {
    const image = new ImageData(new Uint8ClampedArray(raster.data), raster.width, raster.height)
    canvas.current?.getContext('2d')?.putImageData(image, 0, 0)
  }, [raster])
  const { width, height } = raster
  const pending = anchor && pointer && maskBounds(raster, anchor, pointer)
  const pixel = Math.max(width, height) / 480
  function position(e: MouseEvent<SVGSVGElement>) {
    const r = e.currentTarget.getBoundingClientRect()
    // Edge selection must reach the very last row/column even when a high
    // resolution source has been scaled down to a narrow phone viewport.
    const at = (n: number, span: number) => masking && n <= 3 ? 0 : masking && n >= span - 3 ? 1 : n / span
    return { x: at(e.clientX - r.left, r.width) * width, y: at(e.clientY - r.top, r.height) * height }
  }
  function line(w: DraftWall, offset = 0, length = w.bx - w.ax + w.by - w.ay) {
    const dx = w.ax === w.bx ? 0 : 1
    const dy = w.ay === w.by ? 0 : 1
    const x1 = (w.ax + dx * offset) / scale, y1 = (w.ay + dy * offset) / scale
    return { x1, y1, x2: x1 + dx * length / scale, y2: y1 + dy * length / scale }
  }
  return <div className="relative w-full overflow-hidden border border-border-default bg-white">
    <canvas className="block w-full" width={width} height={height} ref={canvas} />
    <svg viewBox={['0 0', width, height].join(' ')} role="img" tabIndex={walls ? undefined : 0}
      aria-label={walls ? '自动描图预览' : masking ? '点选遮盖区的两个对角' : '点击图上两点校准'}
      className={'absolute inset-0 h-full w-full ' + (walls ? '' : 'cursor-crosshair')}
      onPointerMove={e => { if (anchor) setHover(position(e)) }}
      onPointerLeave={() => setHover(undefined)}
      onKeyDown={e => {
        if (walls) return
        const p = pointer || { x: Math.round(width / 2), y: Math.round(height / 2) }
        const step = e.shiftKey ? 10 : 1
        const dx = e.key === 'ArrowRight' ? step : e.key === 'ArrowLeft' ? -step : 0
        const dy = e.key === 'ArrowDown' ? step : e.key === 'ArrowUp' ? -step : 0
        if (e.key === 'Home') setKeyboardPoint({ x: 0, y: 0 })
        else if (e.key === 'End') setKeyboardPoint({ x: width, y: height })
        else if (e.key === 'Enter' || e.key === ' ') {
          onPoint(p)
          if (anchor) { setKeyboardPoint(undefined); setHover(undefined) }
        }
        else if (dx || dy) setKeyboardPoint({ x: Math.min(width, Math.max(0, p.x + dx)), y: Math.min(height, Math.max(0, p.y + dy)) })
        else return
        e.preventDefault()
        e.stopPropagation()
      }}
      onClick={e => { if (!walls) { setKeyboardPoint(undefined); setHover(undefined); onPoint(position(e)) } }}>
      {masks.map((m, i) => <rect key={i} {...m} fill="none" stroke="#0f766e" strokeWidth={pixel} strokeDasharray={4 * pixel} />)}
      {masking && pending && <rect {...pending} fill="white" fillOpacity="0.8" stroke="#0f766e" strokeWidth={2 * pixel} />}
      {masking && anchor && <circle cx={anchor.x} cy={anchor.y} r={4 * pixel} fill="#0f766e" />}
      {!walls && pointer && <circle cx={pointer.x} cy={pointer.y} r={4 * pixel} fill="none" stroke="#4338ca" strokeWidth={pixel} />}
      {!walls && !masking && points.length === 2 && <line x1={points[0].x} y1={points[0].y} x2={points[1].x} y2={points[1].y}
        stroke="#dc2626" strokeWidth={2 * pixel} strokeDasharray={5 * pixel} />}
      {!walls && !masking && points.map((point, i) => <circle key={i} cx={point.x} cy={point.y} r={5 * pixel}
        stroke="white" strokeWidth={pixel} fill="#dc2626" />)}
      {walls?.map((w, i) => <g key={i} className="cursor-pointer" onClick={() => onSelect(i)}>
        <line {...line(w)} stroke={i === selected ? '#ef4444' : '#2563eb'} opacity={0.82}
          strokeWidth={Math.max(pixel * 3, w.thickness / scale)} />
        {w.openings.map((o, j) => <line key={j} {...line(w, o.offset, o.width)}
          stroke={o.kind === 'door' ? '#f59e0b' : '#10b981'} strokeWidth={5 * pixel} />)}
        <line {...line(w)} stroke="transparent" strokeWidth={15 * pixel} />
      </g>)}
      {marks.map((m, i) => <g key={i} data-review={m.cause} className="cursor-pointer" onClick={() => onSelect(m.index)}>
        {m.cause !== 'loose' && <path d={`M ${m.ax / scale} ${m.ay / scale} L ${m.bx / scale} ${m.by / scale}`}
          stroke="#7e22ce" strokeWidth={6 * pixel} strokeDasharray={6 * pixel} />}
        <circle cx={(m.ax + m.bx) / (2 * scale)} cy={(m.ay + m.by) / (2 * scale)}
          fill="#7e22ce" stroke="white" r={7 * pixel} strokeWidth={pixel} />
        <text x={(m.ax + m.bx) / (2 * scale)} y={(m.ay + m.by) / (2 * scale)}
          textAnchor="middle" dy=".35em" fill="white" fontSize={11 * pixel} fontWeight="bold">!</text>
      </g>)}
    </svg>
  </div>
}
