import { useLayoutEffect, useMemo } from 'react'
import type { Workspace } from './AgentProvider.tsx'
import { Button } from '../../components/ui/button.tsx'
import { drawingFor, type EditorPreview, type ReviewData } from './ImportReview.tsx'
import type { FurnitureMove } from './client.ts'
import type { Item } from '../../api/client.ts'

type Props = {
  workspace: Workspace
  moves: FurnitureMove[]
  draft?: ReviewData
  busy: boolean
  expired: boolean
  onCancel: () => void
  onConfirm: () => void
}
function describe(m: FurnitureMove) {
  const dx = m.x - m.fromX,
    dy = m.y - m.fromY
  return (
    [
      dx ? (dx > 0 ? '右移' : '左移') + Number(Math.abs(dx).toFixed(2)) + ' cm' : '',
      dy ? (dy > 0 ? '下移' : '上移') + Number(Math.abs(dy).toFixed(2)) + ' cm' : '',
    ]
      .filter(Boolean)
      .join('，') || '调整朝向'
  )
}
export default function MoveReview({ workspace, moves, draft, busy, expired, onCancel, onConfirm }: Props) {
  const { types, plan, onPreview } = workspace
  const scene = useMemo<EditorPreview>(() => {
    const base = draft
      ? drawingFor(draft.draft, draft.result, types, plan)
      : { plan, items: [], append: true, token: crypto.randomUUID() }
    const ghosts = moves.map(
      (m, n): Item => ({
        id: 'ghost-move-' + n,
        name: m.name,
        typeKey: m.typeKey,
        kind: types.find((t) => t.key === m.typeKey)?.kind ?? 'furniture',
        x: m.x,
        y: m.y,
        rotation: m.rotation,
        roomName: m.roomName,
        roomHash: m.roomHash,
      }),
    )
    return { ...base, opacity: 1, items: [...base.items, ...ghosts], moves }
  }, [types, plan, moves, draft])
  useLayoutEffect(() => {
    onPreview(scene)
    return () => onPreview(null)
  }, [onPreview, scene])
  return (
    <section aria-label="移动预览" className="flex min-h-0 flex-1 flex-col gap-3 p-3 text-xs text-text-secondary">
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto leading-relaxed">
        <h3 className="text-sm font-semibold text-text-primary">这个位置合适吗？</h3>
        <p>原位置保留实图，绿色箭头指向半透明的目标位置。</p>
        <div className="divide-y divide-border-default rounded-xl border border-border-default bg-bg-app px-3">
          {moves.map((m) => (
            <div key={m.id} className="py-2">
              <div className="flex flex-wrap justify-between gap-1">
                <strong className="text-text-primary">{m.name}</strong>
                <span className="font-medium text-accent">{describe(m)}</span>
              </div>
              <p>
                {m.roomName ? m.roomName + ' · ' : ''}({m.fromX}, {m.fromY}) → ({m.x}, {m.y}) cm
              </p>
            </div>
          ))}
        </div>
        <p>{draft ? '确认后更新草稿，原户型保持不变。' : '确认后只修改摆放位置，设备开关状态保持不变。'}</p>
        {expired && <p role="alert">预览已过期，请取消后重新发送。</p>}
      </div>
      <div className="grid grid-cols-2 gap-2">
        <Button size="sm" disabled={busy} onClick={onCancel}>
          取消移动
        </Button>
        <Button size="sm" disabled={busy || expired} variant="default" onClick={onConfirm}>
          确认移动
        </Button>
      </div>
    </section>
  )
}
