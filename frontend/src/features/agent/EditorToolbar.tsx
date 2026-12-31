import { useMemo, useRef, useState } from 'react'
import { ChevronDown, Paperclip, ScanEye, Undo2, X } from 'lucide-react'
import type { AssistantScope } from './AgentProvider.tsx'
import type { ChatRoute } from '../mascot/ChatModels.tsx'
import { describeItem, type Attachment } from './editorActions.ts'
import { inferInput, thumbnail } from './inference.ts'
import { toast } from 'sonner'
import { supportGraph } from './sceneReferences'
import type { WorkFocus } from './workMemory'
import { isTableObject } from '../plan/tabletop'

type Props = {
  scope: AssistantScope
  route: ChatRoute
  focus?: WorkFocus
  input: string
  disabled: boolean
  reviewCanvas: () => void
  send: (text: string, attachment?: Attachment) => void
  open: (tool: 'trace' | 'memory') => void
}

export default function EditorToolbar({ scope: s, route, focus, input, disabled, send, open, reviewCanvas }: Props) {
  const [menu, setMenu] = useState(false)
  const chooser = useRef<HTMLInputElement>(null)
  const scanner = useRef<HTMLInputElement>(null)
  const [image, setImage] = useState<{ jpeg: string; original: File }>()
  const selected = s.selected
  const supports = useMemo(() => supportGraph(s.items, new Map(s.types.map((t) => [t.key, t]))), [s.items, s.types])
  const base = selected && s.items.find((i) => i.id === supports.get(selected.id))
  const discussed =
    route.direct && route.canvas && focus && focus.id !== selected?.id && (!selected || selected.id === focus.selection)
      ? s.items.find((i) => i.id === focus.id)
      : undefined
  const type = s.types.find((t) => t.key === selected?.typeKey)
  const placement =
    selected && type?.mount === 'floor' && isTableObject(selected.typeKey)
      ? base
        ? '在「' + base.name + '」桌面上'
        : supports.get(selected.id) === null
          ? '桌面重叠，位置待核对'
          : '在地面上'
      : undefined
  const wallIndex = s.plan.walls.findIndex((w) => w.id === s.selectedWall)
  const wall = s.plan.walls[wallIndex]
  const room = s.plan.rooms.find((r) => r.hash === s.selectedRoom)
  const option = 'w-full rounded-md px-3 py-2 text-left hover:bg-bg-subtle disabled:opacity-50'
  const prompt = input.trim() || '请按图纸绘制户型，核对门窗与比例。'
  return (
    <div className="space-y-1 text-xs">
      <div className="flex items-center gap-1.5">
        <input
          ref={chooser}
          multiple
          hidden
          type="file"
          accept="image/png,image/jpeg,.json"
          aria-label="添加图纸或 JSON"
          onChange={(e) => {
            const files = Array.from(e.target.files ?? [])
            e.target.value = ''
            if (files.length) send(input.trim() || '导入户型与家具', { files })
          }}
        />
        <input
          ref={scanner}
          hidden
          type="file"
          accept="image/png,image/jpeg"
          aria-label="选择模型识图文件"
          onChange={(e) => {
            const file = e.target.files?.[0]
            e.target.value = ''
            if (file)
              void thumbnail(file)
                .then((jpeg) => setImage({ jpeg, original: file }))
                .catch((err) => toast.error(err.message))
          }}
        />
        <button
          type="button"
          className="flex items-center gap-1 rounded-md px-1.5 py-1 hover:bg-bg-subtle disabled:opacity-50"
          aria-label="一键导入户型与家具"
          title="选择图纸和 JSON 后直接导入"
          disabled={disabled || !s.canEdit}
          onClick={() => chooser.current?.click()}
        >
          <Paperclip size={13} />
          导入
        </button>
        <button
          type="button"
          className="inline-flex items-center gap-0.5 rounded-md p-1 hover:bg-bg-subtle"
          disabled={disabled}
          aria-label="更多工具"
          aria-expanded={menu}
          onClick={() => setMenu((v) => !v)}
        >
          工具
          <ChevronDown size={12} />
        </button>
        {route.direct && route.canvas && route.target?.vision && (
          <button
            type="button"
            title="预览当前二维画布，确认后发送给所选模型复核"
            disabled={disabled || !s.canEdit}
            onClick={() => {
              setMenu(false)
              setImage(undefined)
              reviewCanvas()
            }}
            className="inline-flex shrink-0 items-center gap-0.5 rounded-md px-1 py-1 text-accent hover:bg-accent-soft disabled:opacity-50"
          >
            <ScanEye size={13} />
            看画布
          </button>
        )}
        {s.canUndo && (
          <button
            type="button"
            className="ml-auto flex items-center gap-1 rounded-md px-1 py-1 font-medium text-accent hover:bg-accent-soft"
            disabled={disabled || !s.canEdit}
            onClick={() => send('撤回上一步')}
          >
            <Undo2 size={14} />
            撤回上一步
          </button>
        )}
      </div>
      {(s.items.length > 0 || wall || room) && (
        <div className="rounded-lg border border-border-default bg-bg-app px-2 py-1 text-[11px]">
          {s.items.length > 0 && (
            <select
              className="block w-full truncate bg-bg-app py-0.5 text-text-primary"
              aria-label="画布物品"
              value={selected?.id ?? ''}
              onChange={(e) => s.inspect(e.target.value)}
            >
              <option value="" disabled>
                {wall
                  ? '已选中墙 ' + (wallIndex + 1)
                  : room
                    ? '已选房间 · ' + (room.name || '未命名')
                    : '点选画布物品 · ' + s.items.length + ' 件'}
              </option>
              {s.items.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.name} · {i.roomName || s.plan.rooms.find((r) => r.hash === i.roomHash)?.name || '未命名房间'}
                </option>
              ))}
            </select>
          )}
          {discussed && (
            <button
              type="button"
              className="flex w-full min-w-0 items-center gap-2 rounded-md bg-accent-soft px-1.5 py-1 text-left text-accent hover:underline disabled:opacity-60"
              disabled={disabled}
              aria-label={'定位对话中的' + discussed.name}
              onClick={() => s.inspect(discussed.id)}
            >
              <span className="min-w-0 flex-1 truncate">正在说 · {describeItem(s, discussed)}</span>
              <span className="shrink-0">在画布定位</span>
            </button>
          )}
          {selected ? (
            <p className="max-h-12 overflow-auto leading-relaxed text-text-secondary" aria-label="选中物品详情">
              {describeItem(s, selected)}
              {placement ? ' · ' + placement : ''} · {type?.name} · {type?.defaultWidth} × {type?.defaultDepth} 厘米 ·
              坐标 ({+selected.x.toFixed(1)}, {+selected.y.toFixed(1)}) · {selected.rotation}°{' '}
              {selected.wallId ? '挂墙' : ''} {type?.capabilities.map((c) => c.name).join('、')}
            </p>
          ) : wall ? (
            <p aria-label="选中墙体详情">
              墙 {wallIndex + 1} · 长 {Math.round(Math.hypot(wall.bx - wall.ax, wall.by - wall.ay))} 厘米 · 厚{' '}
              {wall.thickness} 厘米
            </p>
          ) : room ? (
            <p>
              {room.name || '未命名房间'} · {room.areaM2.toFixed(1)} 平方米
            </p>
          ) : null}
        </div>
      )}
      {menu && (
        <div className="absolute bottom-28 left-2 z-20 w-48 rounded-xl border border-border-default bg-bg-surface p-1.5 shadow-xl">
          <button
            type="button"
            className={option}
            disabled={disabled || !route.target?.vision || !route.target?.configured || !s.canDraw}
            onClick={() => {
              setMenu(false)
              scanner.current?.click()
            }}
          >
            模型识图
          </button>
          <button
            type="button"
            className={option}
            onClick={() => {
              setMenu(false)
              open('trace')
            }}
          >
            精细描图
          </button>
          <button
            type="button"
            className={option}
            onClick={() => {
              setMenu(false)
              open('memory')
            }}
          >
            物品记忆
          </button>
          <button type="button" className={option} onClick={() => setMenu(false)}>
            关闭
          </button>
        </div>
      )}
      {image && route.target && (
        <section
          aria-label="模型识图授权"
          className="absolute inset-2 z-30 space-y-3 overflow-y-auto rounded-xl border border-border-default bg-bg-surface p-4 shadow-xl"
        >
          <button className="float-right" type="button" aria-label="返回编辑" onClick={() => setImage(undefined)}>
            <X size={16} />
          </button>
          <strong>发送给 {route.target.model}</strong>
          <p>仅发送下方缩略图和文字。{!input.trim() && '原图留在本机核对墙线。'}识别通过后会直接绘制，可撤回。</p>
          <img
            className="max-h-48 w-full object-contain"
            alt="即将发送的缩略图"
            src={'data:image/jpeg;base64,' + image.jpeg}
          />
          <p>{prompt}</p>
          <button
            type="button"
            className="rounded-lg bg-accent px-3 py-2 text-accent-foreground"
            disabled={disabled || !route.target.vision || !s.canDraw}
            onClick={() => {
              const vision = inferInput(
                {
                  mode: 'agent',
                  prompt,
                  image: image.jpeg,
                  history: [],
                  target: route.target!,
                  draft: { automatic: true, version: s.version, walls: [] },
                },
                { image: true },
              )
              setImage(undefined)
              send(prompt, { vision, original: input.trim() ? undefined : image.original })
            }}
          >
            确认外发
          </button>
        </section>
      )}
    </div>
  )
}
