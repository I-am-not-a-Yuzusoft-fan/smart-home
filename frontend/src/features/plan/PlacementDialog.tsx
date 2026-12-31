import { useMemo, useState } from 'react'
import type { Item, ItemType, Plan } from '../../api/client.ts'
import { Button } from '../../components/ui/button.tsx'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog.tsx'
import { Input } from '../../components/ui/input.tsx'
import { polygonCentroid } from './dimensions.ts'
import { pointInPolygon } from './geometry.ts'
import { coordinatePlacement, type Placement } from './placement.ts'
import { isTable, isTableObject } from './tabletop.ts'

type Props = {
  type: ItemType
  scale: number
  plan: Plan
  items: Item[]
  types: Map<string, ItemType>
  saving: boolean
  pendingBinding?: { name:string; x?:number; y?:number }
  onPlace: (placement: Placement, name: string) => Promise<boolean>
  onClose: () => void
}

export default function PlacementDialog({ type, scale, plan, items, types, saving, pendingBinding, onPlace, onClose }: Props) {
  const [name, setName] = useState(pendingBinding?.name ?? type.name)
  const [x, setX] = useState(String(pendingBinding?.x ?? ''))
  const [y, setY] = useState(String(pendingBinding?.y ?? ''))
  const [failed, setFailed] = useState(false)
  const placement = useMemo(() => coordinatePlacement(type, x, y, scale, plan, items, types), [type, x, y, scale, plan, items, types])
  const room = placement && plan.rooms.find((r) => pointInPolygon(placement, r.ring))
  const blocked = placement?.blocked?.replace('（Alt 强制放置）', '')
  const center = (hash: string) => {
    const chosen = plan.rooms.find((r) => r.hash === hash)
    if (!chosen) return
    const point = polygonCentroid(chosen.ring)
    setX(String(Math.round(point.x)))
    setY(String(Math.round(point.y)))
  }
  const walls = plan.walls.filter((w) => Math.abs(w.arcExtent ?? 0) < .5)
  const surfaces = pendingBinding && isTableObject(type.key) ? items.filter((i) => isTable(i.typeKey)) : []
  const points = plan.walls.flatMap((w) => [{ x: w.ax, y: w.ay }, { x: w.bx, y: w.by }])
  if (placement) points.push(placement)
  const xs = points.map((p) => p.x)
  const ys = points.map((p) => p.y)
  const pad = Math.max(type.defaultWidth, type.defaultDepth) / 2 + 26
  const minX = Math.min(...xs) - pad
  const minY = Math.min(...ys) - pad
  const valid = placement && !blocked && name.trim() && [...name.trim()].length <= 64 && !saving
  return (
    <Dialog open onOpenChange={(show) => { if (!show && !saving) onClose() }}>
      <DialogContent className="max-h-[90dvh] max-w-md overflow-auto">
        <DialogHeader>
          <DialogTitle>放置{type.name}</DialogTitle>
          <DialogDescription>
            {pendingBinding ? '先选择位置，返回米家扫码页确认绑定后才会添加到画布。' : ''}
            输入相对于画布左上角的中心坐标，单位为厘米。确认前请核对吸附后的位置和房间。
          </DialogDescription>
        </DialogHeader>
        <label className="grid gap-1 text-sm">名称
          <Input value={name} onChange={(e) => setName(e.target.value)} />
          {[...name.trim()].length > 64 && <span className="text-xs text-status-danger">名称最多 64 个字。</span>}
        </label>
        {type.mount === 'wall' ? (
          <label className="grid gap-1 text-sm">从直墙中点开始
            <select className="min-h-10 rounded-md border border-border-default bg-bg-surface p-2" value="" onChange={(e) => {
              const wall = walls.find((w) => w.id === e.target.value)
              if (wall) {
                setX(String((wall.ax + wall.bx) / 2))
                setY(String((wall.ay + wall.by) / 2))
              }
            }}>
              <option value="">{walls.length ? '选一面墙自动填入坐标' : '请先绘制直墙'}</option>
              {walls.map((w, i) => <option key={w.id} value={w.id}>{i + 1} · ({w.ax}, {w.ay}) → ({w.bx}, {w.by})</option>)}
            </select>
          </label>
        ) : !!plan.rooms.length && (
          <label className="grid gap-1 text-sm">从房间中心开始
            <select className="min-h-10 rounded-md border border-border-default bg-bg-surface p-2" value="" onChange={(e) => center(e.target.value)}>
              <option value="">选一个房间自动填入坐标</option>
              {plan.rooms.map((r, i) => <option key={r.hash} value={r.hash}>{r.name || '未命名房间 ' + (i + 1)}</option>)}
            </select>
          </label>
        )}
        {surfaces.length > 0 && (
          <label className="grid gap-1 text-sm">放在桌面上
            <select className="min-h-10 min-w-0 rounded-md border border-border-default bg-bg-surface p-2" value="" onChange={(e) => {
              const surface = surfaces.find(i => i.id === e.target.value)
              if (!surface) return
              setX(String(surface.x))
              setY(String(surface.y))
            }}>
              <option value="">选一张书桌或茶几</option>
              {surfaces.map(i => (
                <option key={i.id} value={i.id}>
                  {i.roomName || '未分配房间'} · {i.name}（{Math.round(i.x)}, {Math.round(i.y)}）
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="grid grid-cols-2 gap-3">
          <label className="grid gap-1 text-sm">横向 X
            <Input type="number" inputMode="decimal" min={0} max={5000} value={x} onChange={(e) => setX(e.target.value)} />
          </label>
          <label className="grid gap-1 text-sm">纵向 Y
            <Input type="number" inputMode="decimal" min={0} max={5000} value={y} onChange={(e) => setY(e.target.value)} />
          </label>
        </div>
        {placement && (
          <svg aria-label="墙线与放置位置示意" role="img" className="h-36 w-full rounded-md bg-bg-subtle"
            viewBox={[minX, minY, Math.max(...xs) - minX + pad, Math.max(...ys) - minY + pad].join(' ')}>
            {plan.walls.map((w) => <line key={w.id} x1={w.ax} y1={w.ay} x2={w.bx} y2={w.by}
              stroke="currentColor" strokeWidth={w.thickness} opacity={.5} />)}
            {items.map((it) => <circle key={it.id} cx={it.x} cy={it.y} r={8} fill="currentColor" opacity={.3} />)}
            <rect x={-type.defaultWidth / 2} y={-type.defaultDepth / 2} width={type.defaultWidth} height={type.defaultDepth}
              transform={`translate(${placement.x} ${placement.y}) rotate(${placement.rotation})`}
              fill={blocked ? 'var(--color-status-danger)' : 'var(--color-accent)'} stroke="currentColor" strokeWidth={2} />
          </svg>
        )}
        <p role="status" className="text-sm text-text-secondary">
          {!placement ? '请输入 0 至 5000 的坐标。' : blocked || [
            room?.name || '未分配房间', Math.round(placement.x) + ' × ' + Math.round(placement.y) + ' 厘米', placement.snapped ? '已吸附' : '',
          ].filter(Boolean).join(' · ')}
        </p>
        {failed && <p role="alert" className="text-sm text-status-danger">保存未完成，请先核对画布与设备清单。</p>}
        <div className="flex justify-end gap-2">
          <Button variant="outline" disabled={saving} onClick={onClose}>取消</Button>
          <Button disabled={!valid} onClick={async () => {
            if (!placement || !valid) return
            if (await onPlace(placement, name.trim())) onClose()
            else setFailed(true)
          }}>{saving ? '保存中…' : pendingBinding ? '使用这个位置' : '确认放置'}</Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
