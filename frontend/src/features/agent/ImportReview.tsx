import { useEffect, useState } from 'react'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog.tsx'
import { Button } from '../../components/ui/button.tsx'
import { resolveItemIcon } from '../../lib/icons.tsx'
import { pointInPolygon } from '../plan/geometry.ts'
import type { Workspace } from './AgentProvider.tsx'
import type { Draft, PlanPreview } from './client.ts'
import { readBundle, bundleWidth, combine, widthFrom, wallTypes } from './importDraft.ts'
import { edges, type Visual } from './vision.ts'
import { readRaster } from './raster.ts'

export async function prepareFiles(files: File[], prompt: string, version: number, signal: AbortSignal) {
  const image = files.find((f) => /image\/(png|jpeg)/.test(f.type))
  const json = files.find((f) => /\.json$/i.test(f.name))
  if (!files.length || Number(!!image) + Number(!!json) !== files.length || (image && image === json))
    throw Error('请选择一张 PNG/JPEG、一份 JSON，或两者各一份。')
  if (json && json.size > 524288) throw Error('JSON 文件不能超过 512 KB。')
  const bundle = json ? readBundle(await json.text()) : undefined
  let visual: (Visual & { source: string; width: number }) | undefined
  let overlay: Overlay | undefined
  if (image) {
    const precise = bundleWidth(bundle)
    const width = precise ?? widthFrom(prompt)
    const anchors =
      bundle?.items.filter((i) => wallTypes.has(i.typeKey)).map(({ x, y, rotation }) => ({ x, y, rotation })) ?? []
    const raster = await readRaster(image)
    signal.throwIfAborted()
    visual = await new Promise<Visual & { source: string; width: number }>((resolve, reject) => {
      const worker = new Worker(new URL('./vision.worker.ts', import.meta.url), { type: 'module' })
      const timeout = window.setTimeout(() => {
        close()
        reject(Error('识图超时，请裁剪为单层户型后重试。'))
      }, 15000)
      const close = () => {
        window.clearTimeout(timeout)
        worker.terminate()
        signal.removeEventListener('abort', abort)
      }
      const abort = () => {
        close()
        reject(Error('已取消'))
      }
      signal.addEventListener('abort', abort, { once: true })
      worker.onmessage = ({ data }) => {
        close()
        if (data.visual) resolve(data.visual)
        else reject(Error(data.error))
      }
      worker.onerror = () => {
        close()
        reject(Error('无法启动本机识图。'))
      }
      worker.postMessage({ raster, width, anchors, source: precise ? '户型 JSON' : '指定总宽' }, [
        raster.data.buffer,
      ])
    })
    overlay = {
      file: image,
      x: -visual.bounds.left,
      y: -visual.bounds.top,
      width: raster.width * visual.ratio,
      height: raster.height * visual.ratio,
    }
  }
  const task = combine(version, bundle, visual)
  return {
    ...task,
    overlay,
    resultWidth: visual?.width,
    scale: visual?.source ?? (task.draft.append ? '现有户型' : '户型 JSON'),
    editable: !!image && !bundleWidth(bundle),
  }
}

type Overlay = { file: File; x: number; y: number; width: number; height: number }
export type ReviewData = Awaited<ReturnType<typeof prepareFiles>> & { result: PlanPreview }
type Props = ReviewData & {
  workspace: Workspace
  busy: boolean
  expired: boolean
  onConfirm: () => void
  onCancel: () => void
  onRetry: (width?: number) => void
  onAddItems?: (file: File) => void
}

function existing({ plan }: Workspace): Draft['walls'] {
  return plan.walls.map((w) => ({
    ...w,
    ax: Math.min(w.ax, w.bx),
    ay: Math.min(w.ay, w.by),
    bx: Math.max(w.ax, w.bx),
    by: Math.max(w.ay, w.by),
    openings: plan.openings
      .filter((o) => o.wallId === w.id)
      .map((o) => ({
        ...o,
        offset:
          w.ax > w.bx || w.ay > w.by
            ? Math.abs(w.ax - w.bx) + Math.abs(w.ay - w.by) - o.offset - o.width
            : o.offset,
      })),
  }))
}

// Choose a free spot in the room, including concave outlines. Silence a
// label if it would cover the icon the user is trying to verify.
function roomLabel(points: [number, number][], name: string, size: number, items: { x: number; y: number }[]) {
  const ring = points.map(([x, y]) => ({ x, y }))
  const xs = points.map((p) => p[0]),
    ys = points.map((p) => p[1])
  const left = Math.min(...xs),
    top = Math.min(...ys)
  const width = Math.max(...xs) - left,
    height = Math.max(...ys) - top
  const half = Math.max(size * 0.55, name.length * size * 0.3)
  for (const fy of [0.5, 0.28, 0.72, 0.16, 0.84]) {
    for (const fx of [0.5, 0.3, 0.7]) {
      const x = left + fx * width,
        y = top + fy * height
      if (items.some((i) => Math.abs(x - i.x) < half + size * 0.6 && Math.abs(y - i.y) < size)) continue
      if (
        ![-half, 0, half].every((dx) =>
          [-0.42, 0.42].every((dy) => pointInPolygon({ x: x + dx, y: y + dy * size }, ring)),
        )
      )
        continue
      return (
        <text
          x={x}
          y={y}
          textAnchor="middle"
          dominantBaseline="central"
          fontSize={size * 0.56}
          fill="#103e54"
          fontWeight="600"
          stroke="#f8fcfe"
          strokeWidth={size * 0.17}
          paintOrder="stroke"
        >
          {name}
        </text>
      )
    }
  }
  return null
}

export default function ImportReview({
  draft,
  result,
  summary,
  scale,
  overlay,
  editable,
  workspace,
  busy,
  expired,
  onCancel,
  onConfirm,
  onRetry,
  onAddItems,
}: Props) {
  const walls = draft.append ? existing(workspace) : draft.walls
  const { left, top, width, height } = edges(walls)
  const items = result.layout.objects ?? []
  const [src, setSrc] = useState('')
  const [opacity, setOpacity] = useState(76)
  const [span, setSpan] = useState(String(width))
  const [picked, pick] = useState<number>()
  const fixed = items.filter((i) => i.fixed).length
  const mounted = items.filter((i) => i.wall != null).length
  const symbol = Math.max(12, Math.max(width, height) / 27)
  const pad = symbol * 1.25
  const changed = editable && Number(span) !== width
  useEffect(() => {
    if (!overlay) return
    const url = URL.createObjectURL(overlay.file)
    setSrc(url)
    return () => URL.revokeObjectURL(url)
  }, [overlay])
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onCancel()
      }}
    >
      <DialogContent
        className="flex h-[92dvh] w-[96vw] max-w-6xl flex-col gap-3 overflow-hidden bg-bg-surface/95 p-3 sm:p-5"
        onInteractOutside={(e) => e.preventDefault()}
      >
        <div className="pr-8">
          <DialogTitle>Agent · {draft.append ? '追加物品' : '户型与家具预览'}</DialogTitle>
          <DialogDescription className="mt-1">
            尚未写入　{result.rooms} 个房间 · {result.area} ㎡
            {!draft.append && ' · ' + result.doors + ' 扇门 · ' + result.windows + ' 扇窗'} · {items.length} 件物品
          </DialogDescription>
        </div>
        <div className="grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)_minmax(0,32%)] gap-3 md:grid-cols-[minmax(0,1fr)_17rem] md:grid-rows-1">
          <div className="relative flex min-h-0 flex-col overflow-hidden rounded-xl border border-border-default bg-[#f4f8fa] text-[#223644]">
            <svg
              className="min-h-0 w-full flex-1"
              viewBox={[left - pad, top - pad, width + 2 * pad, height + 2 * pad].join(' ')}
              aria-label="拟导入的墙体、门窗与物品位置"
              role="img"
            >
              <defs>
                <pattern id="preview-grid" width={50} height={50} patternUnits="userSpaceOnUse">
                  <path d="M50 0H0V50" fill="none" stroke="#dae7eb" />
                </pattern>
              </defs>
              <rect
                x={left - pad}
                y={top - pad}
                width={width + 2 * pad}
                height={height + 2 * pad}
                fill="url(#preview-grid)"
              />
              {src && overlay && (
                <image
                  href={src}
                  x={left + overlay.x}
                  y={top + overlay.y}
                  width={overlay.width}
                  height={overlay.height}
                  opacity={0.46}
                  preserveAspectRatio="none"
                />
              )}
              <g opacity={opacity / 100} data-testid="ghost">
                {Object.entries(result.outlines).map(([hash, points], n) => (
                  <polygon
                    key={hash}
                    points={points.join(' ')}
                    fill={['#bce7e3', '#cbdcf0', '#eee1cc'][n % 3]}
                    fillOpacity=".48"
                  />
                ))}
                {walls.map((w, j) => (
                  <g key={j}>
                    <line
                      x1={w.ax}
                      y1={w.ay}
                      x2={w.bx}
                      y2={w.by}
                      stroke="#193c53"
                      strokeLinecap="square"
                      strokeWidth={w.thickness}
                    />
                    {w.openings.map((o, k) => {
                      const x = w.ax === w.bx ? 0 : 1,
                        y = 1 - x
                      return (
                        <line
                          key={k}
                          x1={w.ax + x * o.offset}
                          y1={w.ay + y * o.offset}
                          x2={w.ax + x * (o.offset + o.width)}
                          y2={w.ay + y * (o.offset + o.width)}
                          stroke={o.kind === 'door' ? '#dd770d' : '#009587'}
                          strokeWidth={w.thickness + 1}
                        />
                      )
                    })}
                  </g>
                ))}
                {items.map((p, i) => {
                  const t = workspace.types.find((t) => t.key === p.typeKey)
                  const Icon = resolveItemIcon(t?.icons, p.typeKey, t?.kind)
                  const w = t?.defaultWidth ?? symbol,
                    h = t?.defaultDepth ?? symbol
                  const selected = picked === i
                  const ink = selected ? '#b34b09' : p.wall != null ? '#007469' : '#175da2'
                  return (
                    <g
                      key={i}
                      transform={'translate(' + p.x + ' ' + p.y + ')'}
                      onClick={() => pick(i)}
                      className="cursor-pointer"
                    >
                      <title>
                        {p.roomName} · {p.name}
                      </title>
                      <rect
                        x={-w / 2}
                        y={-h / 2}
                        width={w}
                        height={h}
                        rx={5}
                        fill={ink}
                        fillOpacity=".16"
                        stroke={ink}
                        strokeWidth={2}
                        transform={'rotate(' + p.rotation + ')'}
                      />
                      <circle
                        fill={selected ? '#ffefb7' : 'white'}
                        stroke={ink}
                        strokeWidth={selected ? 5 : 2}
                        r={symbol / 2}
                      />
                      <Icon
                        x={-symbol * 0.32}
                        y={-symbol * 0.32}
                        width={symbol * 0.64}
                        height={symbol * 0.64}
                        color={ink}
                        strokeWidth={2}
                      />
                    </g>
                  )
                })}
                {Object.entries(result.outlines).map(([hash, points]) => {
                  const name =
                    result.layout.names?.find((n) => n.hash === hash)?.name ??
                    (draft.append ? workspace.plan.rooms.find((r) => r.hash === hash)?.name : undefined)
                  return name ? <g key={hash}>{roomLabel(points, name, symbol, items)}</g> : null
                })}
              </g>
            </svg>
            <div className="flex flex-wrap items-center gap-2 px-3 pb-2 text-xs">
              <span className="font-medium">
                {picked !== undefined ? items[picked]?.roomName + ' · ' + items[picked]?.name : '橙色门 · 绿色窗'}
              </span>
              <label className="ml-auto flex items-center gap-1">
                成图透明度
                <input
                  type="range"
                  aria-label="成图透明度"
                  min={0}
                  max={100}
                  className="w-20"
                  value={100 - opacity}
                  onChange={(e) => setOpacity(100 - Number(e.target.value))}
                />
              </label>
            </div>
          </div>
          <div className="min-h-0 space-y-2 overflow-y-auto overscroll-contain pr-1 text-xs leading-relaxed">
            <div className="space-y-1 rounded-lg border border-border-default bg-bg-app p-2.5">
              <p className="font-semibold">
                {scale} · {width} × {height} 厘米
              </p>
              {scale.includes('估算') && <p>比例为估算，请核对面积。知道实际宽度时可以直接改数值。</p>}
              {editable && (
                <label className="flex items-center gap-2">
                  外墙总宽
                  <input
                    className="w-20 rounded border border-border-default bg-bg-surface p-1"
                    type="number"
                    value={span}
                    min={50}
                    max={5000}
                    onChange={(e) => setSpan(e.target.value)}
                  />{' '}
                  厘米
                </label>
              )}
              <p>{summary}</p>
            </div>
            <p className="font-medium">
              新增 {items.length} 件物品 · 挂墙 {mounted} 件 · 校正 {fixed} 件
            </p>
            {onAddItems && (
              <label className="block cursor-pointer rounded border border-accent-border bg-accent-soft p-2 text-center font-medium text-accent focus-within:ring-2">
                补充家具 JSON
                <input
                  type="file"
                  className="sr-only"
                  accept=".json"
                  disabled={busy}
                  onChange={(e) => {
                    const f = e.target.files?.[0]
                    if (f) onAddItems(f)
                  }}
                />
              </label>
            )}
            {!!result.layout.names?.length && <p>房间 · {result.layout.names.map((r) => r.name).join('、')}</p>}
            {items.map((i, n) => (
              <button
                type="button"
                key={n}
                onClick={() => pick(n)}
                aria-pressed={picked === n}
                className="block w-full rounded-md border border-border-default px-2 py-1.5 text-left hover:bg-bg-subtle aria-pressed:border-accent-border aria-pressed:bg-accent-soft"
              >
                {i.roomName} · {i.name} {i.fixed ? '已校正' : ''}
                <span className="block text-text-secondary">
                  {i.reason} ({+i.x.toFixed(1)}, {+i.y.toFixed(1)})
                </span>
              </button>
            ))}
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <span className="mr-auto text-xs text-text-secondary">
            {expired ? '预览已过期，请重新生成。' : '一次确认整张图。可整体撤销，不绑定或操作真机。'}
          </span>
          <Button size="sm" disabled={busy} onClick={onCancel}>
            取消
          </Button>
          {changed || expired ? (
            <Button
              variant="default"
              size="sm"
              disabled={busy || Number(span) < 50 || Number(span) > 5000 || !Number.isInteger(Number(span))}
              onClick={() => onRetry(changed || editable ? Number(span) : undefined)}
            >
              重新生成
            </Button>
          ) : (
            <Button size="sm" variant="default" disabled={busy} onClick={onConfirm}>
              确认导入
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
