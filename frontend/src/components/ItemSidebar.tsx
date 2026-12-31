import { GripVertical, QrCode, Search } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type ButtonHTMLAttributes } from 'react'
import type { Item, ItemKind, ItemType, Room } from '../api/client.ts'
import { liveValuesFor, stateSummary } from '../features/control/live.ts'
import { useNow } from '../features/control/useNow.ts'
import { deviceReady } from '../features/device/binding.ts'
import { isMijiaSensor } from '../features/device/mijiaIdentity.ts'
import { isTableLamp } from '../features/plan/tabletop.ts'
import { planMaterials, type Material } from '../features/plan/materials.ts'
import { ItemGraphic } from '../features/plan/itemArtwork2d.tsx'
import type { CanvasTheme } from '../lib/useCanvasTheme.ts'
import { ItemIcon } from '../lib/icons.tsx'
import { cn } from '../lib/utils.ts'
import { useLiveStore } from '../store/liveState.ts'
import { Badge } from './ui/badge.tsx'
import { Input } from './ui/input.tsx'

export type ItemFilters = {
  room: string
  kind: '' | ItemKind
  q: string
}

type Props = {
  theme: CanvasTheme
  types: ItemType[]
  items: Item[]
  rooms: Room[]
  filters: ItemFilters
  selectedItemId: string | null
  onFiltersChange: (patch: Partial<ItemFilters>) => void
  onPreview: (type: ItemType, pointer: PointerEvent) => boolean
  onPlace: (type: ItemType) => void
  onDiscoverMijia?: (pointer?: PointerEvent) => void
  materialBusy?: boolean
  onDropType: (type: ItemType, pointer: PointerEvent) => void
  onCancelDrag: () => void
  onSelectItem: (id: string, keyboard?: boolean) => void
}

/**
 * 「户型编辑」模式下的左侧素材库 + 已放物品筛选。
 * 直接捕获指针，避免系统拖放在鼠标旁额外绘制按钮的矩形快照。
 */
export default function ItemSidebar({
  theme,
  types,
  items,
  rooms,
  filters,
  selectedItemId,
  onFiltersChange,
  onSelectItem,
  onPreview,
  onDropType,
  onPlace,
  onDiscoverMijia,
  materialBusy = false,
  onCancelDrag,
}: Props) {
  const drag = useRef<{ pointerId: number; x: number; y: number; button: HTMLButtonElement } | null>(null)
  const [grab, setGrab] = useState<{ material: Material; x: number; y: number } | null>(null)

  const cancelDrag = useCallback(() => {
    const current = drag.current
    if (!current) return
    drag.current = null
    if (current.button.hasPointerCapture(current.pointerId)) {
      current.button.releasePointerCapture(current.pointerId)
    }
    setGrab(null)
    onCancelDrag()
  }, [onCancelDrag])

  useEffect(() => {
    if (materialBusy) cancelDrag()
  }, [materialBusy, cancelDrag])

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (drag.current && e.key === 'Escape') {
        e.preventDefault()
        cancelDrag()
      }
    }
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('blur', cancelDrag)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('blur', cancelDrag)
      cancelDrag()
    }
  }, [cancelDrag])

  // The discovery tile has no catalogue type until the scan returns. Carry
  // only the pointer position and never drop a placeholder into the plan.
  function materialDrag(material: Material): ButtonHTMLAttributes<HTMLButtonElement> {
    if (materialBusy) return { disabled: true, draggable: false }
    const choose = (pointer?: PointerEvent) => {
      if (material.action === 'scan') onDiscoverMijia?.(pointer)
      else if (pointer) onDropType(material.type, pointer)
      else onPlace(material.type)
    }
    const cancel = (e: { pointerId: number }) => {
      if (drag.current?.pointerId === e.pointerId) cancelDrag()
    }
    return {
      draggable: false,
      onClick: (e) => {
        if (!e.detail) choose()
      },
      onPointerDown: (e) => {
        if (e.button !== 0 || !e.isPrimary || drag.current) return
        e.preventDefault()
        e.currentTarget.setPointerCapture(e.pointerId)
        drag.current = { pointerId: e.pointerId, x: e.clientX, y: e.clientY, button: e.currentTarget }
      },
      onPointerMove: (e) => {
        if (drag.current?.pointerId !== e.pointerId) return
        const overPlan = material.action === 'place' && onPreview(material.type, e.nativeEvent)
        setGrab(overPlan ? null : { material, x: e.clientX, y: e.clientY })
      },
      onPointerUp: (e) => {
        if (drag.current?.pointerId !== e.pointerId) return
        const clicked = Math.hypot(e.clientX - drag.current.x, e.clientY - drag.current.y) <= 6
        cancelDrag()
        choose(clicked ? undefined : e.nativeEvent)
      },
      onPointerCancel: cancel,
      onLostPointerCapture: cancel,
    }
  }

  const materials = planMaterials(types, !!onDiscoverMijia)
  const namedRooms = useMemo(() => rooms.filter((room) => room.name), [rooms])
  const liveStates = useLiveStore((store) => store.states)
  const nowMs = useNow()
  const typeByKey = useMemo(() => new Map(types.map((typ) => [typ.key, typ])), [types])
  const summaryOf = (item: Item) => {
    if (item.kind !== 'device') return ''
    const type = typeByKey.get(item.typeKey)
    if (isMijiaSensor(item.typeKey)) return '米家 · 未接入实时读数'
    if (!deviceReady(item, type)) return '未接入'
    return stateSummary(type, liveValuesFor(liveStates, item.id, type, nowMs))
  }
  const visibleItems = useMemo(() => {
    const q = filters.q.trim().toLowerCase()
    return items.filter((item) => {
      if (filters.room && item.roomHash !== filters.room) return false
      if (filters.kind && item.kind !== filters.kind) return false
      if (q && !item.name.toLowerCase().includes(q)) return false
      return true
    })
  }, [filters, items])

  return (
    <div className="flex h-full flex-col overflow-y-auto p-3">
      {grab && (
        <div
          aria-hidden="true"
          className="pointer-events-none fixed z-50 flex items-center gap-2 text-xs font-semibold text-text-primary"
          style={{ left: grab.x - 19, top: grab.y - 15, textShadow: '0 0 3px var(--color-bg-surface)' }}
        >
          <span className="h-[30px] w-[38px] opacity-75">
            {grab.material.action === 'scan' ? (
              <QrCode className="h-6 w-6" />
            ) : (
              <ItemGraphic type={grab.material.type} theme={theme} />
            )}
          </span>
          {grab.material.action === 'scan' ? grab.material.name : grab.material.type.name}
        </div>
      )}
      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold tracking-wide text-text-secondary">素材库 · 点选或拖入画布</h2>
          <Badge variant="secondary">{materials.length}</Badge>
        </div>
        <div className="grid gap-1.5">
          {materials.map((material) => {
            if (material.action === 'scan')
              return (
                <button
                  key={material.action}
                  type="button"
                  {...materialDrag(material)}
                  data-material={material.key}
                  aria-label={material.name}
                  className="flex w-full cursor-grab touch-pan-y select-none items-center gap-2 rounded-[var(--radius-sm)] border border-accent/25 bg-accent/5 px-2.5 py-2 text-left text-accent hover:bg-accent/10 disabled:cursor-wait disabled:opacity-50"
                >
                  <QrCode aria-hidden="true" className="h-5 w-5 shrink-0" />
                  <span>
                    <span className="block text-xs font-medium">{material.name}</span>
                    <span className="block text-[11px] text-text-secondary">点选或拖到画布，扫码识别</span>
                  </span>
                </button>
              )
            const typ = material.type
            return (
              <button
                key={'place:' + typ.key}
                type="button"
                data-material={typ.key}
                {...materialDrag(material)}
                className="group flex cursor-grab touch-pan-y select-none items-center gap-3 px-2.5 py-2 text-left hover:text-accent active:cursor-grabbing disabled:cursor-wait disabled:opacity-50"
                title={`点选输入坐标或拖拽放置「${typ.name}」`}
              >
                <span className="pointer-events-none h-8 w-10 shrink-0">
                  <ItemGraphic type={typ} theme={theme} />
                </span>
                <div className="min-w-0 flex-1">
                  <span className="block truncate text-xs font-medium text-text-primary">{typ.name}</span>
                  <span className="block truncate text-[10px] text-text-muted">
                    {typ.kind === 'device' ? '设备' : '家具'} · {typ.defaultWidth}×{typ.defaultDepth}cm
                    {typ.mount === 'wall'
                      ? ' · 挂墙'
                      : typ.mount === 'ceiling'
                        ? ' · 吸顶'
                        : isTableLamp(typ.key)
                          ? ' · 地面或桌面'
                          : ' · 落地'}
                  </span>
                </div>
                <GripVertical className="h-3.5 w-3.5 shrink-0 text-text-muted/50" />
              </button>
            )
          })}
        </div>
      </section>

      <section className="mt-4 space-y-2 border-t border-border-default pt-4">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold tracking-wide text-text-secondary">已放置物品</h2>
          <span className="text-[11px] text-text-muted">
            {visibleItems.length}/{items.length}
          </span>
        </div>

        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-text-muted" />
          <Input
            value={filters.q}
            onChange={(e) => onFiltersChange({ q: e.target.value })}
            placeholder="按名称筛选…"
            className="h-8 pl-8 text-xs"
          />
        </div>

        <div className="grid grid-cols-2 gap-1.5">
          <select
            aria-label="按房间筛选"
            value={filters.room}
            onChange={(e) => onFiltersChange({ room: e.target.value })}
            className="h-7 rounded-[var(--radius-sm)] border border-border-default bg-bg-surface px-2 text-[11px] text-text-primary outline-none focus:border-accent"
          >
            <option value="">全部房间</option>
            {namedRooms.map((room) => (
              <option key={room.hash} value={room.hash}>
                {room.name}
              </option>
            ))}
          </select>
          <select
            aria-label="按类别筛选"
            value={filters.kind}
            onChange={(e) => onFiltersChange({ kind: e.target.value as ItemFilters['kind'] })}
            className="h-7 rounded-[var(--radius-sm)] border border-border-default bg-bg-surface px-2 text-[11px] text-text-primary outline-none focus:border-accent"
          >
            <option value="">全部类别</option>
            <option value="device">设备</option>
            <option value="furniture">家具</option>
          </select>
        </div>

        <div className="grid gap-1 pt-1">
          {visibleItems.map((item) => {
            const typ = typeByKey.get(item.typeKey)
            const selected = item.id === selectedItemId
            const summary = summaryOf(item)
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={selected}
                aria-label={`${item.roomName || '未分配房间'} ${item.name} 选择并编辑`}
                onClick={(event) => onSelectItem(item.id, event.detail === 0)}
                className={cn(
                  'flex cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] border px-2.5 py-1.5 text-left transition-colors',
                  selected
                    ? 'border-accent bg-accent-soft/70'
                    : 'border-border-default bg-bg-surface hover:bg-bg-subtle/60',
                )}
              >
                <ItemIcon
                  iconName={typ?.icons}
                  typeKey={item.typeKey}
                  kind={item.kind}
                  className="h-3.5 w-3.5 shrink-0 text-text-muted"
                />
                <div className="min-w-0 flex-1">
                  <span className="block truncate text-xs font-medium text-text-primary">{item.name}</span>
                  <span className="flex items-center gap-1 truncate text-[10px] text-text-muted">
                    {item.roomName || '未分配房间'}
                    {summary ? <span className="text-accent">· {summary}</span> : null}
                  </span>
                </div>
              </button>
            )
          })}
          {visibleItems.length === 0 ? (
            <p className="py-4 text-center text-xs text-text-muted">没有匹配的物品</p>
          ) : null}
        </div>
      </section>
    </div>
  )
}
