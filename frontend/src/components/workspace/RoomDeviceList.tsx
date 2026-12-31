import { Heart, PencilRuler, Search, Sparkles, Type } from 'lucide-react'
import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { sendItemCommand, type Item, type ItemType, type Room, type SessionUser } from '../../api/client.ts'
import { canWrite, sensitive } from '../../features/access/access.ts'
import { liveValuesFor, stampedSummary } from '../../features/control/live.ts'
import { reviewConflict, usePendingCommands, withDeviceCommand } from '../../features/control/pending.ts'
import { dispatchWithFreshRequestId } from '../../features/control/retry.ts'
import { useNow } from '../../features/control/useNow.ts'
import { deviceReady } from '../../features/device/binding.ts'
import { isMijiaSensor } from '../../features/device/mijiaIdentity.ts'
import { ItemIcon } from '../../lib/icons.tsx'
import { cn } from '../../lib/utils.ts'
import { useLiveStore } from '../../store/liveState.ts'
import { Badge } from '../ui/badge.tsx'
import { Button } from '../ui/button.tsx'
import { Input } from '../ui/input.tsx'
import { Skeleton } from '../ui/skeleton.tsx'

type Props = {
  user: SessionUser
  items: Item[]
  types: ItemType[]
  rooms: Room[]
  loading?: boolean
  isAdmin: boolean
  selectedItemId: string | null
  onSelectItem: (id: string, keyboard?: boolean) => void
  onSwitchToEdit?: () => void
}

type FilterMode = 'all' | 'controllable' | 'sensor' | 'favorite'

/**
 * 「运行控制」模式下的左侧栏：按房间分组的设备与传感器速览，支持搜索与行内一键开关。
 */
export default function RoomDeviceList({
  user,
  items,
  types,
  rooms,
  loading = false,
  isAdmin,
  selectedItemId,
  onSelectItem,
  onSwitchToEdit,
}: Props) {
  const preference = `smarthome:favorites:${user.householdId}:${user.id}`
  const [favorites, setFavorites] = useState<string[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(preference) || '[]')
      return Array.isArray(saved) ? saved.filter((s) => typeof s === 'string') : []
    } catch { return [] }
  })
  const [large, setLarge] = useState(() => {
    try { return localStorage.getItem('smarthome:large-device-list') === 'true' } catch { return false }
  })
  const connected = useLiveStore((s) => s.connected)

  function favorite(id: string) {
    const next = favorites.includes(id) ? favorites.filter((i) => i !== id) : [...favorites, id]
    setFavorites(next)
    try { localStorage.setItem(preference, JSON.stringify(next)) } catch { /* 仍可在本次使用 */ }
  }

  const [q, setQ] = useState('')
  const [filterMode, setFilterMode] = useState<FilterMode>('all')
  const pending = usePendingCommands((s) => s.byItem)
  const conflicts = usePendingCommands((s) => s.conflicts)
  const liveStates = useLiveStore((s) => s.states)
  const nowMs = useNow()

  const typeByKey = useMemo(() => new Map(types.map((t) => [t.key, t])), [types])
  const roomNameByHash = useMemo(() => {
    const map = new Map<string, string>()
    for (const r of rooms) {
      if (r.name) map.set(r.hash, r.name)
    }
    return map
  }, [rooms])

  const devices = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return items.filter((item) => {
      if (item.kind !== 'device') return false
      const typ = typeByKey.get(item.typeKey)
      const writable = Boolean(typ?.capabilities.some((c) => c.writable))
      if (filterMode === 'controllable' && !typ?.capabilities.some((c) => c.writable && canWrite(user, item, c.key, nowMs))) return false
      if (filterMode === 'favorite' && !favorites.includes(item.id)) return false
      if (filterMode === 'sensor' && writable) return false
      if (needle) {
        const roomLabel = (item.roomName || (item.roomHash ? roomNameByHash.get(item.roomHash) : '') || '').toLowerCase()
        if (!item.name.toLowerCase().includes(needle) && !roomLabel.includes(needle)) return false
      }
      return true
    })
  }, [items, typeByKey, filterMode, q, roomNameByHash, favorites, user, nowMs])

  const groups = useMemo(() => {
    const map = new Map<string, { label: string; items: Item[] }>()
    for (const dev of devices) {
      const key = dev.roomHash || '__unassigned__'
      const label = dev.roomName || (dev.roomHash ? roomNameByHash.get(dev.roomHash) : undefined) || '未分配房间'
      const entry = map.get(key)
      if (entry) entry.items.push(dev)
      else map.set(key, { label, items: [dev] })
    }
    return Array.from(map.entries()).sort(([a], [b]) => {
      if (a === '__unassigned__') return 1
      if (b === '__unassigned__') return -1
      return 0
    })
  }, [devices, roomNameByHash])

  async function quickToggle(item: Item, capKey: string, nextValue: boolean) {
    if (!connected || sensitive(item) || !canWrite(user, item, capKey, Date.now()) || pending[item.id] || conflicts[item.id]) return
    const stamp = liveStates[item.id + ':' + capKey]?.ts
    if (!stamp) return
    await withDeviceCommand(item.id, '开关', async (signal) => {
      const result = await dispatchWithFreshRequestId(item.id, capKey, '开关', nextValue, sendItemCommand, undefined, stamp)
      if (!result.ok && result.failed.conflict) await reviewConflict(item.id, result.failed, signal)
      if (signal.aborted) return
      if (result.ok) toast.success(`${item.name} 已${nextValue ? '开启' : '关闭'}`)
      else toast.error(`${item.name} · ${result.failed.message} 请先在详情核对最新设备状态。`)
    })
  }

  return (
    <div className="flex h-full flex-col">
      <div className="space-y-2.5 border-b border-border-default p-3">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold tracking-wide text-text-secondary">房间与设备速览</h2>
          <Button variant={large ? 'soft' : 'ghost'} size="xs" aria-pressed={large} onClick={() => {
            setLarge(!large)
            try { localStorage.setItem('smarthome:large-device-list', String(!large)) } catch { /* 可继续使用 */ }
          }}><Type className="h-3 w-3" />大字</Button>
          <Badge variant="secondary">{devices.length} 台</Badge>
        </div>

        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-text-muted" />
          <Input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            aria-label="搜索设备或房间"
            placeholder="搜索设备或房间…"
            className="h-8 pl-8 text-xs"
          />
        </div>

        <div className="grid grid-cols-4 gap-1 rounded-[var(--radius-sm)] bg-bg-subtle p-0.5 text-[11px]">
          {(
            [
              ['all', '全部'],
              ['favorite', '常用'],
              ['controllable', '受控'],
              ['sensor', '传感'],
            ] as const
          ).map(([val, label]) => (
            <button
              key={val}
              type="button"
              aria-pressed={filterMode === val}
              onClick={() => setFilterMode(val)}
              className={cn(
                'cursor-pointer rounded-[calc(var(--radius-sm)-2px)] py-1 font-medium transition-colors',
                filterMode === val
                  ? 'bg-bg-surface text-text-primary shadow-[var(--shadow-sm)]'
                  : 'text-text-muted hover:text-text-primary',
              )}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {loading ? (
          <div className="space-y-2.5">
            <Skeleton className="h-4 w-20" />
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-4 w-16" />
            <Skeleton className="h-12 w-full" />
          </div>
        ) : groups.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-[var(--radius-md)] border border-dashed border-border-strong bg-bg-subtle/40 px-4 py-8 text-center">
            <Sparkles className="mb-2 h-6 w-6 text-text-muted" />
            <p className="text-xs font-medium text-text-primary">
              {items.some((i) => i.kind === 'device') ? '没有匹配的设备' : isAdmin ? '还没有布放智能设备' : '暂时没有可访问的设备'}
            </p>
            <p className="mt-1 text-[11px] text-text-muted">
              {items.some((i) => i.kind === 'device')
                ? (filterMode === 'favorite' ? '在全部设备中点击爱心，加入常用设备。' : '试试清空搜索关键字或切换筛选分类')
                : isAdmin ? '切换到户型编辑模式，从素材库添加灯光、空调或传感器' : '请联系管理员确认你的授权范围'}
            </p>
            {isAdmin && onSwitchToEdit && !items.some((i) => i.kind === 'device') ? (
              <Button variant="soft" size="xs" className="mt-3" onClick={onSwitchToEdit}>
                <PencilRuler className="h-3 w-3" />
                去户型编辑放置
              </Button>
            ) : null}
          </div>
        ) : (
          <div className="space-y-4">
            {groups.map(([key, group]) => (
              <section key={key} className="space-y-1.5">
                <div className="flex items-center justify-between px-1">
                  <span className="text-[11px] font-semibold text-text-muted">{group.label}</span>
                  <span className="text-[10px] text-text-muted">{group.items.length}</span>
                </div>
                <ul className="space-y-1">
                  {group.items.map((dev) => {
                    const typ = typeByKey.get(dev.typeKey)
                    const sensor = isMijiaSensor(dev.typeKey)
                    const ready = !sensor && deviceReady(dev, typ)
                    const vals = ready ? liveValuesFor(liveStates, dev.id, typ, nowMs) : {}
                    const { label: summary, time } = ready
                      ? stampedSummary(typ, vals, (key) => liveStates[dev.id + ':' + key]?.ts, nowMs)
                      : { label: sensor ? '米家 · 未接入实时读数' : '未接入', time: '' }
                    const powerCap = ready
                      ? typ?.capabilities.find(
                          (c) => c.writable && c.type === 'bool' && (c.key === 'power' || c.key === 'on'),
                        )
                      : undefined
                    const isOn = !!powerCap && vals[powerCap.key] === true
                    const known = powerCap && typeof vals[powerCap.key] === 'boolean'
                    const quick = powerCap && !sensitive(dev) && canWrite(user, dev, powerCap.key, nowMs)
                    const selected = dev.id === selectedItemId
                    const active = pending[dev.id]
                    const conflict = conflicts[dev.id]
                    const title = group.label + ' ' + dev.name
                    const saved = favorites.includes(dev.id)
                    return (
                      <li key={dev.id} className={cn(
                        'flex flex-wrap items-center gap-1 rounded-[var(--radius-sm)] border p-1.5 transition-colors',
                        selected ? 'border-accent bg-accent-soft/70' : 'border-border-default bg-bg-surface hover:border-border-strong',
                      )}>
                        <button
                          type="button"
                          onClick={(event) => onSelectItem(dev.id, event.detail === 0)}
                          aria-label={`${title} ${!connected && ready ? '缓存 ' : ''}${summary || '状态未知'}${time ? ' 更新于 ' + time : ''} 查看详情`}
                          aria-pressed={selected}
                          className="flex min-h-11 min-w-24 flex-1 cursor-pointer items-center gap-1.5 rounded-md text-left focus-visible:outline-2 focus-visible:outline-accent"
                        >
                          {!large && (
                            <span aria-hidden className={cn(
                              'flex h-6 w-6 shrink-0 items-center justify-center rounded-[var(--radius-sm)]',
                              isOn ? 'bg-status-warning-soft text-status-warning' : 'bg-bg-subtle text-text-muted',
                            )}>
                              <ItemIcon iconName={typ?.icons} typeKey={dev.typeKey} kind={dev.kind} className="h-3.5 w-3.5" />
                            </span>
                          )}
                          <span className="min-w-0 space-y-0.5">
                            <span className={cn('block break-words font-medium text-text-primary', large ? 'text-base' : 'text-xs')}>{dev.name}</span>
                            <span className={cn('block break-words text-text-muted', large ? 'text-sm' : 'text-[11px]')}>
                              {!connected && ready ? '缓存 · ' : ''}{summary || typ?.name || dev.typeKey}
                            </span>
                            {time && <span className={cn('block tabular-nums text-text-muted', large ? 'text-sm' : 'text-[11px]')} title="状态更新时间">{time}</span>}
                            {active && <span role="status" className="block text-xs text-accent">
                              {active.label} · {nowMs - active.startedAt >= 3000 ? '仍在等待确认，请勿重复操作' : '正在等待确认'}
                            </span>}
                            {conflict && <span className="block text-xs text-status-warning">操作冲突，点此核对详情</span>}
                          </span>
                        </button>
                        <Button variant="ghost" size="icon" className={cn('min-h-8 min-w-8', saved ? 'text-accent' : 'text-text-muted')}
                          onClick={() => favorite(dev.id)} aria-pressed={saved} aria-label={`${title} ${saved ? '移出常用' : '加入常用'}`}>
                          <Heart aria-hidden className={cn('h-4 w-4', saved && 'fill-current')} />
                        </Button>
                        {quick && known && (
                          <button type="button" role="switch" aria-checked={isOn}
                            aria-label={`${title} 开关`} title={`${isOn ? '关闭' : '开启'}${dev.name}`}
                            disabled={!connected || !!active || !!conflict || !liveStates[dev.id + ':' + powerCap.key]?.ts}
                            onClick={() => void quickToggle(dev, powerCap.key, !isOn)}
                            className="flex h-11 min-w-11 cursor-pointer items-center justify-center rounded-md focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            <span aria-hidden className={cn('rounded-full p-[3px]', isOn ? 'bg-accent' : 'bg-border-strong')}>
                              <span className={cn('block h-4 w-4 rounded-full bg-white shadow-sm', isOn ? 'ml-4' : 'mr-4')} />
                            </span>
                          </button>
                        )}
                      </li>
                    )
                  })}
                </ul>
              </section>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
