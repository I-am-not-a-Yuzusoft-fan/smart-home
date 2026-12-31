import { useLayoutEffect, useMemo, useState } from 'react'
import { Button } from '../../components/ui/button.tsx'
import type { Item, Plan, ItemType, Wall } from '../../api/client.ts'
import type { Workspace } from './AgentProvider.tsx'
import type { Draft, ImportItem, PlanPreview } from './client.ts'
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
  let visual: (Visual & { source: string; width: number; objects?: ImportItem[] }) | undefined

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
      worker.postMessage(
        {
          raster,
          width,
          anchors,
          objects: !bundle && /识别.*家具|图中家具|图上的家具/.test(prompt),
          source: precise ? '户型 JSON' : '指定总宽',
        },
        [raster.data.buffer],
      )
    })
  }
  const task = combine(version, bundle, visual)
  if (visual?.objects) {
    task.draft.items = visual.objects
    task.summary += ' 根据轮廓识别到 ' + visual.objects.length + ' 件候选家具，请核对类型和位置。'
  }
  return {
    ...task,
    overlay: !!image,
    resultWidth: visual?.width,
    scale: visual?.source ?? (task.draft.append ? '现有户型' : '户型 JSON'),
    editable: !!image && !bundleWidth(bundle),
  }
}

export type ReviewData = Awaited<ReturnType<typeof prepareFiles>> & { result: PlanPreview }
type Props = ReviewData & {
  workspace: Workspace
  busy: boolean
  expired: boolean
  onConfirm: () => void
  onCancel: () => void
  onRetry: (width?: number) => void
  onAddItems?: (file: File) => void
  onAsk: (prompt: string) => void
  outbound?: React.ReactNode
  directAdjust?: boolean
  localAdjust?: boolean
  response?: string
}

export type EditorPreview = {
  plan: Plan
  items: Item[]
  opacity: number
  token: string
  append: boolean
  moves?: import('./client.ts').FurnitureMove[]
}

// Build view data without registering anything in the live inventory, edit
// history, websocket store or device controls. All IDs are local to the drawing.
export function drawingFor(draft: Draft, result: PlanPreview, types: ItemType[], existing: Plan) {
  const corners = new Map<string, Plan['corners'][number]>()
  const corner = (x: number, y: number) => {
    const id = 'draft-' + x + '-' + y
    corners.set(id, { id, x, y })
    return id
  }
  const walls: Wall[] = draft.walls.map((w, n) => ({
    id: 'draft-wall-' + n,
    aId: corner(w.ax, w.ay),
    bId: corner(w.bx, w.by),
    ax: w.ax,
    ay: w.ay,
    bx: w.bx,
    by: w.by,
    thickness: w.thickness,
    arcExtent: 0,
  }))
  const rooms = Object.entries(result.outlines).map(([hash, points]) => {
    const label = result.layout.names?.find((r) => r.hash === hash)
    const info = result.inferredRooms?.find((r) => r.hash === hash)
    const ring = points.map(([x, y]) => ({ x, y }))
    return {
      hash,
      ring,
      name: label?.name,
      kind: label?.kind,
      areaM2:
        info?.areaM2 ??
        Math.abs(
          points.reduce((sum, [x, y], n) => {
            const [u, v] = points[(n + 1) % points.length]
            return sum + x * v - y * u
          }, 0),
        ) / 20000,
    }
  })
  const openings = draft.walls.flatMap((w, n) =>
    w.openings.map((o, k) => ({
      ...o,
      id: 'draft-opening-' + n + '-' + k,
      wallId: walls[n].id,
      height: o.kind === 'door' ? 210 : 120,
      sill: o.kind === 'door' ? 0 : 90,
    })),
  )
  const plan: Plan = draft.append
    ? {
        ...existing,
        rooms: existing.rooms.map((room) => {
          const hint = result.layout.names?.find((r) => r.hash === room.hash)
          return hint ? { ...room, ...hint } : room
        }),
      }
    : {
        walls,
        rooms,
        corners: [...corners.values()],
        openings,
        version: draft.version,
        openWalls: 0,
        openWallIds: [],
        staleRooms: [],
        underlay: null,
      }
  const items: Item[] = (result.layout.objects ?? []).map((i, n) => ({
    id: 'draft-item-' + n,
    typeKey: i.typeKey,
    name: i.name,
    x: i.x,
    y: i.y,
    rotation: i.rotation,
    roomHash: i.roomHash,
    roomName: i.roomName,
    kind: types.find((t) => t.key === i.typeKey)?.kind ?? 'furniture',
  }))
  return { plan, items, token: result.token || crypto.randomUUID(), append: !!draft.append }
}

function downloadDraft(draft: Draft, result: PlanPreview) {
  const data = {
    format: 'smart-home-layout-1',
    version: 1,
    unit: 'cm',
    walls: draft.walls,
    rooms: result.layout.names ?? [],
    items: (result.layout.objects ?? []).map(({ typeKey, name, x, y, rotation, roomName, roomHash }) => ({
      typeKey,
      name,
      x,
      y,
      rotation,
      roomName,
      roomHash,
    })),
  }
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }))
  const a = document.createElement('a')
  a.href = url
  a.download = '房间草稿.json'
  a.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}
export default function ImportReview({
  draft,
  result,
  summary,
  scale,
  editable,
  workspace,
  busy,
  expired,
  onCancel,
  onConfirm,
  onRetry,
  onAddItems,
  onAsk,
  directAdjust,
  localAdjust,
  outbound,
  response,
}: Props) {
  const { onPreview, types, plan } = workspace
  const drawing = useMemo(() => drawingFor(draft, result, types, plan), [draft, result, types, plan])
  const b = edges(
    drawing.plan.walls.map((w) => ({
      ...w,
      ax: Math.min(w.ax, w.bx),
      ay: Math.min(w.ay, w.by),
      bx: Math.max(w.ax, w.bx),
      by: Math.max(w.ay, w.by),
      openings: [],
    })),
  )
  const [span, setSpan] = useState(String(b.width))
  const [adjust, setAdjust] = useState('')
  const [opacity, setOpacity] = useState(82)
  const changed = editable && Number(span) !== b.width
  const items = result.layout.objects ?? []
  const stacked = items.flatMap((i) => {
    if (!['lamp', 'desk_lamp'].includes(i.typeKey)) return []
    const table = items.find((j) => ['desk', 'table'].includes(j.typeKey) && i.x === j.x && i.y === j.y)
    return table ? [i.name + '放在' + table.name + '上'] : []
  })
  useLayoutEffect(() => {
    onPreview({ ...drawing, opacity: opacity / 100 })
  }, [drawing, onPreview, opacity])
  useLayoutEffect(() => () => onPreview(null), [onPreview])
  if (outbound) return <>{outbound}</>
  return (
    <div data-agent-review="true" className="flex min-h-0 flex-1 flex-col gap-2 px-3 pb-3 pt-2 text-xs">
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain leading-relaxed">
        <div className="space-y-1 rounded-xl border border-border-default bg-bg-app p-2.5">
          <p className="font-semibold text-sm">
            {draft.previewOnly ? '独立草稿 · 仅预览' : '编辑画布上的布局合适吗？'}
          </p>
          {draft.previewOnly && <p>当前户型保持原样。可下载 JSON 到空白家庭导入。</p>}
          {result.layout.names?.length === 1 && <p>房间名称 · {result.layout.names[0].name}</p>}
          {stacked.map((text) => (
            <p key={text}>{text}</p>
          ))}
          <p>
            {draft.append ? '仅追加物品' : '已绘制 ' + result.rooms + ' 个房间'} · {result.area} ㎡ · 新增{' '}
            {items.length} 件物品
          </p>
          <p>
            {scale} · 宽 {+(b.width / 100).toFixed(2)} 米 × 深 {+(b.height / 100).toFixed(2)} 米
          </p>
          {editable && scale.includes('估算') && <p className="text-text-secondary">比例为估算，可在下方修改总宽。</p>}
          <p>{summary}</p>
        </div>
        {!!result.conflicts?.length && (
          <p className="rounded border border-border-default bg-bg-app p-2">
            {result.conflicts.join('。')}。请核对平面位置，不同高度的物品可重叠。
          </p>
        )}
        <label className="flex items-center justify-between gap-2">
          成图透明度
          <input
            type="range"
            aria-label="成图透明度"
            min={0}
            max={85}
            className="min-w-0 flex-1"
            value={100 - opacity}
            onChange={(e) => setOpacity(100 - Number(e.target.value))}
          />
          {100 - opacity}%
        </label>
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
        {!!items.length && (
          <details>
            <summary className="cursor-pointer font-medium">
              挂墙 {items.filter((i) => i.wall != null).length} 件 · 校正 {items.filter((i) => i.fixed).length} 件 ·
              查看清单
            </summary>
            {items.map((i, n) => (
              <p className="border-b border-border-default py-1" key={n}>
                {i.roomName} · {i.name} {i.reason}
              </p>
            ))}
          </details>
        )}
        {!draft.previewOnly && (
          <p className="text-text-secondary">尚未写入。确认后可在当前页面整体撤销，不绑定或操作真机。</p>
        )}
      </div>
      {response && (
        <p className="max-h-16 overflow-y-auto text-text-primary" role="status">
          {response}
        </p>
      )}
      <form
        className="flex gap-1"
        onSubmit={(e) => {
          e.preventDefault()
          onAsk(adjust.trim() || '请核对墙线、门窗和家具位置，修复明显错位。')
        }}
      >
        <input
          aria-label="修改成图的要求"
          value={adjust}
          onChange={(e) => setAdjust(e.target.value)}
          disabled={busy}
          maxLength={500}
          className="min-w-0 flex-1 rounded-md border border-border-default bg-bg-app px-2 text-text-primary"
          placeholder="例如，把沙发左移 20 厘米"
        />
        <Button type="submit" size="sm" disabled={busy}>
          {directAdjust ? '让 AI 调整' : localAdjust && /移|挪|搬|放到/.test(adjust) ? '预览移动' : '模型外发预览'}
        </Button>
      </form>
      {expired && <p>预览已过期，请重新生成。</p>}
      <div className="grid shrink-0 grid-cols-2 gap-2">
        <Button size="sm" disabled={busy} onClick={onCancel}>
          取消
        </Button>
        {draft.previewOnly ? (
          <Button size="sm" variant="default" disabled={busy} onClick={() => downloadDraft(draft, result)}>
            下载草稿 JSON
          </Button>
        ) : changed || expired ? (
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
    </div>
  )
}
