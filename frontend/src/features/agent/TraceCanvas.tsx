import { useEffect, useRef } from 'react'
import type { Raster, DraftWall } from './trace.ts'

export type Point = { x: number; y: number }
type Props = {
  raster: Raster; points: Point[]; walls?: DraftWall[]; selected: number; scale: number
  onPoint: (point: Point) => void; onSelect: (index: number) => void
}

export default function TraceCanvas({ raster, points, walls, selected, scale, onPoint, onSelect }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const image = new ImageData(new Uint8ClampedArray(raster.data), raster.width, raster.height)
    canvas.current?.getContext('2d')?.putImageData(image, 0, 0)
  }, [raster])
  const { width, height } = raster
  const pixel = Math.max(width, height) / 480
  function line(w: DraftWall, offset = 0, length = w.bx - w.ax + w.by - w.ay) {
    const dx = w.ax === w.bx ? 0 : 1
    const dy = w.ay === w.by ? 0 : 1
    const x1 = (w.ax + dx * offset) / scale, y1 = (w.ay + dy * offset) / scale
    return { x1, y1, x2: x1 + dx * length / scale, y2: y1 + dy * length / scale }
  }
  return <div className="relative w-full overflow-hidden rounded-md border border-border-default bg-white">
    <canvas className="block w-full" width={width} height={height} ref={canvas} />
    <svg viewBox={['0 0', width, height].join(' ')} role="img" aria-label={walls ? '自动描图预览' : '点击图上两点校准'}
      className={'absolute inset-0 h-full w-full ' + (walls ? '' : 'cursor-crosshair')}
      onClick={e => {
        if (walls) return
        const r = e.currentTarget.getBoundingClientRect()
        onPoint({ x: (e.clientX - r.left) * width / r.width, y: (e.clientY - r.top) * height / r.height })
      }}>
      {!walls && points.length === 2 && <line x1={points[0].x} y1={points[0].y} x2={points[1].x} y2={points[1].y}
        stroke="#dc2626" strokeWidth={2 * pixel} strokeDasharray={5 * pixel} />}
      {!walls && points.map((point, i) => <circle key={i} cx={point.x} cy={point.y} r={5 * pixel}
        stroke="white" strokeWidth={pixel} fill="#dc2626" />)}
      {walls?.map((w, i) => <g key={i} className="cursor-pointer" onClick={() => onSelect(i)}>
        <line {...line(w)} stroke={i === selected ? '#ef4444' : '#2563eb'} opacity={0.82}
          strokeWidth={Math.max(pixel * 3, w.thickness / scale)} />
        {w.openings.map((o, j) => <line key={j} {...line(w, o.offset, o.width)}
          stroke={o.kind === 'door' ? '#f59e0b' : '#10b981'} strokeWidth={5 * pixel} />)}
        <line {...line(w)} stroke="transparent" strokeWidth={15 * pixel} />
      </g>)}
    </svg>
  </div>
}
