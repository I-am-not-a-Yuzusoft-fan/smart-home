import { AlertTriangle, ChevronDown, ChevronRight, MousePointerClick, RotateCcw, Send, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { listItemStates, sendItemCommand, type SessionUser, type Capability, type DeviceBinding, type Item, type ItemType, type Room } from '../api/client.ts'
import { canWrite, describeWindow, sensitive } from '../features/access/access.ts'
import SafetyPanel from '../features/control/SafetyPanel.tsx'
import { hasReading, readingLabel, isCapabilityStale, liveValuesFor, mergeControlValues, stampedSummary } from '../features/control/live.ts'
import {
  dispatchWithFreshRequestId,
  retryFailedCommand,
  type FailedCommand,
} from '../features/control/retry.ts'
import { useNow } from '../features/control/useNow.ts'
import {
  deviceReady,
  homekitBindingOf,
  isHomekitType,
  isMijiaType,
  mijiaBindingOf,
} from '../features/device/binding.ts'
import { ItemIcon } from '../lib/icons.tsx'
import { useLiveStore } from '../store/liveState.ts'
import CapabilityForm, { type CapabilityValues } from './CapabilityForm.tsx'
import HomekitBindingDialog from './HomekitBindingDialog.tsx'
import MijiaBindingDialog from './MijiaBindingDialog.tsx'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from './ui/alert-dialog.tsx'
import { Badge } from './ui/badge.tsx'
import { Button } from './ui/button.tsx'
import { Input } from './ui/input.tsx'
import { Label } from './ui/label.tsx'
import type { WorkspaceMode } from './workspace/AppHeader.tsx'
import HistoryChart from './workspace/HistoryChart.tsx'

type Props = {
  user: SessionUser
  item: Item | null
  type?: ItemType
  rooms: Room[]
  mode?: WorkspaceMode
  isAdmin?: boolean
  onBound: (id: string, binding: DeviceBinding) => void
  onUpdate: (
    id: string,
    patch: {
      name?: string
      roomHash?: string
      x?: number
      y?: number
      rotation?: number
      wallId?: string
      wallOffset?: number
      attrs?: Record<string, unknown>
    },
  ) => Promise<void>
  onDelete: (id: string) => Promise<void>
}

/** 选中物品后的详情与控制面板（嵌入右侧栏「设备详情」Tab）。 */
export default function ItemInspector({
  user,
  item,
  type,
  rooms,
  mode = 'control',
  isAdmin = true,
  onUpdate,
  onBound,
  onDelete,
}: Props) {
  const [confirm, setConfirm] = useState<{
    cap: Capability; value: unknown; current: unknown; ts?: string; room?: string; at: number
  }>()
  const [name, setName] = useState('')
  const [roomHash, setRoomHash] = useState('')
  const [x, setX] = useState('0')
  const [y, setY] = useState('0')
  const [rotation, setRotation] = useState('0')
  const [wallOffset, setWallOffset] = useState('0')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [capabilityValues, setCapabilityValues] = useState<CapabilityValues>({})
  const [draftValues, setDraftValues] = useState<CapabilityValues>({})
  const [controlState, setControlState] = useState<'idle' | 'sending' | 'ok' | 'error'>('idle')
  const [failedCommand, setFailedCommand] = useState<FailedCommand | null>(null)
  const [stateUpdatedAt, setStateUpdatedAt] = useState<Record<string, string>>({})
  const [propsOpen, setPropsOpen] = useState(mode === 'edit')
  const [bindingOpen, setBindingOpen] = useState(false)
  const [homekitBindingOpen, setHomekitBindingOpen] = useState(false)
  const nowMs = useNow()

  const liveStates = useLiveStore((store) => store.states)
  const liveConnected = useLiveStore((store) => store.connected)

  useEffect(() => {
    setPropsOpen(mode === 'edit' || item?.kind === 'furniture')
  }, [mode, item?.kind])

  const liveValues = useMemo(
    () => (item ? liveValuesFor(liveStates, item.id, type, nowMs) : {}),
    [liveStates, item, type, nowMs],
  )
  const mergedValues = useMemo<CapabilityValues>(
    () => mergeControlValues(capabilityValues, liveValues, draftValues),
    [capabilityValues, liveValues, draftValues],
  )
  const updatedAtOf = (key: string) => liveStates[`${item?.id}:${key}`]?.ts ?? stateUpdatedAt[key]

  useEffect(() => {
    if (!item) return
    setName(item.name)
    setRoomHash(item.roomHash ?? '')
    setX(String(item.x))
    setY(String(item.y))
    setRotation(String(item.rotation))
    setWallOffset(String(item.wallOffset ?? 0))
    let cancelled = false
    setConfirm(undefined)
    setError(null)
    setControlState('idle')
    setFailedCommand(null)
    setDraftValues({})
    setBindingOpen(false)
    setHomekitBindingOpen(false)
    if (item.kind === 'device') {
      void listItemStates(item.id)
        .then((states) => {
          if (cancelled) return
          setCapabilityValues(Object.fromEntries(states.map((state) => [state.capabilityKey, state.value])))
          setStateUpdatedAt(Object.fromEntries(states.map((state) => [state.capabilityKey, state.updatedAt])))
        })
        .catch((e) => { if (!cancelled) setError(e instanceof Error ? e.message : '读取设备状态失败') })
    } else {
      setCapabilityValues({})
    }
    return () => { cancelled = true }
  }, [item?.id, item?.name, item?.roomHash, item?.x, item?.y, item?.rotation, item?.wallOffset])

  // 所有 hooks 必须在条件 return 之前：取消选中时 item 变 null，
  // 若把 useMemo 放在 return 后面，React 会因少调用 hook 直接卸载整页（白屏）。
  if (!item) {
    return (
      <div className="flex h-full flex-col items-center justify-center p-6 text-center">
        <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-full bg-bg-subtle text-text-muted">
          <MousePointerClick className="h-5 w-5" />
        </div>
        <p className="text-sm font-medium text-text-primary">未选中设备或物品</p>
        <p className="mt-1 text-xs leading-relaxed text-text-muted">
          点击户型画布或左侧列表中的任意设备，即可在这里实时控制参数或调整位置。
        </p>
      </div>
    )
  }

  const namedRooms = rooms.filter((room) => room.name)
  const mijia = isMijiaType(type)
  const homekit = isHomekitType(type)
  const ready = deviceReady(item, type)
  const summary = stampedSummary(type, liveValues, updatedAtOf, nowMs)
  const binding = mijiaBindingOf(item)
  const homekitBinding = homekitBindingOf(item)
  const grant = user.policy?.grants?.find((g) => g.itemId === item.id)
  const writableCaps = (type?.capabilities ?? []).filter((c) => c.writable && canWrite(user, item, c.key, nowMs))
  const contextName = (item.roomName || '未分配房间') + ' ' + item.name
  const validControls = liveConnected && controlState !== 'sending'
  const confirmedValue = (key: string) => liveStates[`${item.id}:${key}`]?.value ?? capabilityValues[key]
  const hasStale = Boolean(
    type?.capabilities.some((capability) => isCapabilityStale(capability, updatedAtOf(capability.key), nowMs)),
  )

  async function save() {
    if (!item) return
    setFailedCommand(null)
    const nx = Number(x)
    const ny = Number(y)
    const nr = Number(rotation)
    if (!item.wallId && [x, y, rotation].some(v => !v.trim() || !Number.isFinite(Number(v)))) {
      setError('坐标与旋转必须是数字')
      return
    }
    if (!item.wallId && (nx < 0 || nx > 5000 || ny < 0 || ny > 5000)) {
      setError('坐标必须在 0–5000 厘米之间')
      return
    }
    if (!item.wallId && (nr < 0 || nr > 360)) {
      setError('旋转角度必须在 0–360° 之间')
      return
    }
    if (name.trim() === '') {
      setError('名称不能为空')
      return
    }
    if (item.wallId) {
      const nOffset = Number(wallOffset)
      if (!wallOffset.trim() || !Number.isFinite(nOffset) || nOffset < 0) {
        setError('沿墙偏移必须是不小于 0 的数字')
        return
      }
      setSaving(true)
      setError(null)
      try {
        await onUpdate(item.id, {
          name: name.trim(),
          roomHash,
          wallId: item.wallId,
          wallOffset: nOffset,
        })
        toast.success(`已保存「${name.trim()}」属性`)
      } catch (e) {
        const msg = e instanceof Error ? e.message : '保存失败'
        setError(msg)
        toast.error(msg)
      } finally {
        setSaving(false)
      }
      return
    }
    setSaving(true)
    setError(null)
    try {
      await onUpdate(item.id, {
        name: name.trim(),
        roomHash,
        x: nx,
        y: ny,
        rotation: nr,
      })
      toast.success(`已保存「${name.trim()}」属性`)
    } catch (e) {
      const msg = e instanceof Error ? e.message : '保存失败'
      setError(msg)
      toast.error(msg)
    } finally {
      setSaving(false)
    }
  }

  async function finishCommandAttempt(
    itemId: string,
    itemName: string,
    capabilityKey: string,
    capabilityName: string,
    res: Awaited<ReturnType<typeof dispatchWithFreshRequestId>>,
  ) {
    if (!res.ok) {
      setFailedCommand(res.failed)
      setError(res.failed.message)
      setControlState('error')
      toast.error(res.failed.message)
      return
    }
    setDraftValues((current) => {
      const next = { ...current }
      delete next[capabilityKey]
      return next
    })
    setFailedCommand(null)
    setError(null)
    try {
      const states = await listItemStates(itemId)
      setCapabilityValues(Object.fromEntries(states.map((state) => [state.capabilityKey, state.value])))
      setStateUpdatedAt(Object.fromEntries(states.map((state) => [state.capabilityKey, state.updatedAt])))
    } catch {
      // 状态同步已通过 WS 广播推进，刷新列表失败不阻断命令成功态
    }
    setControlState('ok')
    toast.success(res.verified ? '已核实目标状态，未重发' : `${itemName} · ${capabilityName} 已更新`)
  }

  async function dispatchCapability(capabilityKey: string, capabilityName: string, nextValue?: unknown, confirmed = false) {
    if (!item || !validControls || !canWrite(user, item, capabilityKey, Date.now())) return
    const val = nextValue !== undefined ? nextValue : mergedValues[capabilityKey]
    const cap = writableCaps.find((c) => c.key === capabilityKey)
    if (!cap || !hasReading(cap, val)) return
    const current = confirmedValue(capabilityKey)
    const ts = updatedAtOf(capabilityKey)
    if (!confirmed && (sensitive(item) || !hasReading(cap, current))) {
      setConfirm({ cap, value: val, current, ts, room: item.roomHash, at: Date.now() })
      return
    }
    if (confirmed && (!confirm || confirm.ts !== ts || confirm.room !== item.roomHash ||
      confirm.current !== current || Date.now() - confirm.at > 30_000)) {
      setError('设备状态、房间或确认时限已变化。请核对后重新操作。')
      return
    }
    setControlState('sending')
    setError(null)
    setFailedCommand(null)
    const res = await dispatchWithFreshRequestId(
      item.id, capabilityKey, capabilityName, val,
      (id, payload) => sendItemCommand(id, payload, confirmed && sensitive(item)), undefined, ts,
    )
    await finishCommandAttempt(item.id, item.name, capabilityKey, capabilityName, res)
  }

  async function retryLastCommand() {
    if (!item || !failedCommand || failedCommand.itemId !== item.id || controlState === 'sending') return
    const target = failedCommand
    if (!liveConnected || sensitive(item) || !canWrite(user, item, target.capabilityKey, Date.now())) return
    setControlState('sending')
    const res = await retryFailedCommand(target, sendItemCommand)
    await finishCommandAttempt(item.id, item.name, target.capabilityKey, target.capabilityName, res)
  }

  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto p-3.5">
      <AlertDialog open={!!confirm} onOpenChange={(open) => { if (!open) setConfirm(undefined) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认操作「{item.name}」？</AlertDialogTitle>
            <AlertDialogDescription>
              {item.roomName || '未分配房间'} · {confirm?.cap.name}　
              当前{confirm && readingLabel(confirm.cap, confirm.current)}，目标{confirm && readingLabel(confirm.cap, confirm.value)}。
              请确认周围人员和设备安全后再继续。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction disabled={!confirm || !validControls || nowMs - confirm.at > 30_000}
              onClick={() => { if (confirm) void dispatchCapability(confirm.cap.key, confirm.cap.name, confirm.value, true) }}>
              {confirm && nowMs - confirm.at > 30_000 ? '确认已过期' : '确认下发'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {/* 头部摘要 */}
      <div className="flex items-start gap-2.5">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--radius-md)] bg-accent-soft text-accent">
          <ItemIcon iconName={type?.icons} typeKey={item.typeKey} kind={item.kind} className="h-4.5 w-4.5" />
        </div>
        <div className="min-w-0 flex-1">
          <h2 id="active-item-title" tabIndex={-1} className="break-words rounded-sm text-sm font-semibold text-text-primary focus-visible:outline-2 focus-visible:outline-accent">
            {item.name}
          </h2>
          <div className="mt-1 flex flex-wrap items-center gap-1">
            <Badge variant="secondary">{type?.name ?? item.typeKey}</Badge>
            {item.roomName ? <Badge variant="outline">{item.roomName}</Badge> : null}
            {item.kind === 'device' ? (
              <Badge variant={liveConnected ? 'success' : 'warning'}>
                {liveConnected ? '已同步' : '连接中断 · 缓存'}
              </Badge>
            ) : null}
          </div>
        </div>
      </div>

      {error ? (
        <div
          role="alert"
          className="flex items-start justify-between gap-2 rounded-[var(--radius-sm)] border border-status-danger/25 bg-status-danger-soft px-3 py-2 text-xs text-status-danger"
        >
          <div className="flex min-w-0 items-start gap-2">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span className="break-words">{error}</span>
          </div>
          {failedCommand?.unknown && failedCommand.itemId === item.id && !sensitive(item) && writableCaps.some((c) => c.key === failedCommand.capabilityKey) ? (
            <Button
              variant="outline"
              size="xs"
              className="shrink-0"
              disabled={!validControls}
              onClick={() => void retryLastCommand()}
            >
              <RotateCcw className="h-3 w-3" />
              核对并重试
            </Button>
          ) : null}
        </div>
      ) : null}

      {/* 网络设备接入：只有 mijia-lan / homekit-lan 显示；家具/模拟器不出现这些字段。 */}
      {item.kind === 'device' && (mijia || homekit) && isAdmin ? (
        <section className="space-y-2 rounded-[var(--radius-md)] border border-border-default bg-bg-subtle/40 p-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-text-secondary">设备接入</h3>
            <Badge variant={ready ? 'success' : 'warning'}>{ready ? '已绑定' : '未接入'}</Badge>
          </div>
          {ready ? (
            <p className="break-all text-[11px] leading-relaxed text-text-muted">
              {homekit
                ? `${homekitBinding.name || homekitBinding.accessoryId || 'HomeKit 配件'} · IP ${homekitBinding.ip}`
                : `型号 ${binding.model} · device ${binding.deviceId} · IP ${binding.ip}`}
            </p>
          ) : (
            <p className="text-[11px] leading-relaxed text-text-muted">
              {homekit
                ? '填写配件 IP 与一次性设置码完成配对后才能控制这盏灯。设置码不会保存。'
                : '填写型号、device ID 与 IP 并测试连接后才能控制这盏灯。token 由本地未入库配置提供。'}
            </p>
          )}
          <Button
            variant="soft"
            size="xs"
            onClick={() => (homekit ? setHomekitBindingOpen(true) : setBindingOpen(true))}
          >
            {ready ? '编辑绑定' : '填写绑定'}
          </Button>
        </section>
      ) : null}

      {item.kind === 'device' && (mijia || homekit) && !ready && !isAdmin ? (
        <div
          role="status"
          className="rounded-[var(--radius-sm)] border border-status-warning/30 bg-status-warning-soft px-2.5 py-1.5 text-[11px] text-status-warning"
        >
          未接入：请联系管理员完成设备绑定后再控制。
        </div>
      ) : null}

      {/* 设备控制区（运行模式下放在最顶部） */}
      {item.kind === 'device' && type && ready ? (
        <section className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-text-secondary">实时控制与状态</h3>
            <div className="flex items-center gap-1.5">
              <span className="text-xs tabular-nums text-text-secondary">{summary.label}{summary.time && ' · 更新于 ' + summary.time}</span>
              {Object.keys(draftValues).length > 0 ? (
                <Badge variant="warning">未下发</Badge>
              ) : null}
            </div>
          </div>

          {hasStale ? (
            <div
              role="status"
              className="flex items-center gap-1.5 rounded-[var(--radius-sm)] border border-status-warning/30 bg-status-warning-soft px-2.5 py-1.5 text-[11px] text-status-warning"
            >
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              传感器读数超过更新时间窗口，当前不可用
            </div>
          ) : null}

          {!liveConnected && <p role="status" className="text-xs text-status-warning">仅显示最近记录。同步后才能控制，请勿重复下发。</p>}
          {grant && <p className="text-xs text-text-muted">{grant.control ? `可控时段 · ${describeWindow(grant)}（${user.timeZone || 'Asia/Shanghai'}）` : '仅授权查看'}</p>}
          {!isAdmin && (sensitive(item) || !item.roomHash) && <p className="text-xs text-text-muted">门锁、插座和未分配设备仅限管理员操作。</p>}
          <CapabilityForm
            contextName={contextName}
            capabilities={type.capabilities.map((c) => writableCaps.includes(c) ? c : { ...c, writable: false })}
            values={Object.fromEntries(
              type.capabilities.map((capability) => {
                const stale = isCapabilityStale(capability, updatedAtOf(capability.key), nowMs)
                return [capability.key, stale ? undefined : mergedValues[capability.key]]
              }),
            )}
            idPrefix={`control-${item.id}`}
            onChange={(key, value) => {
              const cap = writableCaps.find((c) => c.key === key)
              if (!cap || !validControls) return
              if (cap.type === 'bool') void dispatchCapability(key, cap.name, value)
              else setDraftValues((current) => ({ ...current, [key]: value }))
            }}
            disabled={!validControls}
          />

          {writableCaps.filter((c) => c.type === 'bool' && !hasReading(c, confirmedValue(c.key))).map((cap) => (
            <div className="flex flex-wrap items-center gap-2" key={cap.key}>
              <span className="text-xs text-text-muted">{cap.name}未知，指定目标</span>
              {[true, false].map((value) => (
                <Button size="xs" key={String(value)} disabled={!validControls}
                  onClick={() => void dispatchCapability(cap.key, cap.name, value)}>
                  {cap.key === 'locked' ? (value ? '上锁' : '解锁') : (value ? '开启' : '关闭')}
                </Button>
              ))}
            </div>
          ))}

          {writableCaps.filter((c) => c.type !== 'bool').length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {writableCaps
                .filter((c) => c.type !== 'bool')
                .map((capability) => (
                  <Button
                    key={capability.key}
                    variant={Object.prototype.hasOwnProperty.call(draftValues, capability.key) ? 'default' : 'soft'}
                    size="xs"
                    disabled={!validControls || mergedValues[capability.key] === undefined}
                    onClick={() => void dispatchCapability(capability.key, capability.name)}
                  >
                    <Send className="h-3 w-3" />
                    应用{capability.name}
                  </Button>
                ))}
            </div>
          ) : null}

          <SafetyPanel item={item} type={type} writable={user.policy?.restricted ? [] : writableCaps}
            admin={isAdmin} connected={liveConnected} zone={user.timeZone || 'Asia/Shanghai'} refreshId={controlState} />
          <HistoryChart itemId={item.id} capabilities={type.capabilities} />
        </section>
      ) : null}

      {/* 几何与基础属性（编辑模式默认展开，运行模式默认折叠；仅管理员可改） */}
      {isAdmin ? (
        <section className="rounded-[var(--radius-md)] border border-border-default bg-bg-subtle/40">
          <button
            type="button"
            onClick={() => setPropsOpen((v) => !v)}
            aria-expanded={propsOpen}
            className="flex w-full cursor-pointer items-center justify-between px-3 py-2 text-xs font-medium text-text-secondary hover:text-text-primary"
          >
            <span>位置与基础属性</span>
            {propsOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          </button>

          {propsOpen ? (
            <div className="space-y-2.5 border-t border-border-default p-3">
              <div className="space-y-1">
                <Label htmlFor="insp-name">名称</Label>
                <Input
                  id="insp-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="h-8 text-xs"
                />
              </div>
              {mode === 'edit' && <p className="text-xs text-text-muted">
                {item.wallId ? '沿墙偏移可用键盘调整。' : '用 Tab 选中坐标或角度，输入数值或按上下方向键调整。位置变化时会重新检查房间、吸附与碰撞。'}
                保存后可在非输入框内按 Ctrl 或 ⌘ + Z 撤销。
              </p>}

              <div className="space-y-1">
                <Label htmlFor="insp-room">所属房间</Label>
                <select
                  id="insp-room"
                  value={roomHash}
                  onChange={(e) => setRoomHash(e.target.value)}
                  className="h-8 w-full rounded-[var(--radius-sm)] border border-border-default bg-bg-surface px-2.5 text-xs text-text-primary outline-none focus:border-accent"
                >
                  <option value="">未分配房间</option>
                  {namedRooms.map((room) => (
                    <option key={room.hash} value={room.hash}>
                      {room.name}
                    </option>
                  ))}
                </select>
              </div>

              {!item.wallId && type?.mount === 'wall' ? (
                <p className="rounded-[var(--radius-sm)] bg-status-warning-soft px-2.5 py-1.5 text-[11px] text-status-warning">
                  这件「{type.name}」尚未挂墙：拖到墙边（40px 内）会自动贴合。
                </p>
              ) : item.wallId ? (
                <div className="space-y-1">
                  <Label htmlFor="insp-wall-offset">沿墙偏移（cm）</Label>
                  <Input
                    id="insp-wall-offset"
                    type="number"
                    min={0}
                    value={wallOffset}
                    onChange={(e) => setWallOffset(e.target.value)}
                    className="h-8 text-xs"
                  />
                </div>
              ) : (
                <>
                  <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-1">
                      <Label htmlFor="insp-x">X（cm）</Label>
                      <Input
                        id="insp-x"
                        type="number"
                        value={x}
                        onChange={(e) => setX(e.target.value)}
                        className="h-8 text-xs"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="insp-y">Y（cm）</Label>
                      <Input
                        id="insp-y"
                        type="number"
                        value={y}
                        onChange={(e) => setY(e.target.value)}
                        className="h-8 text-xs"
                      />
                    </div>
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="insp-rot">物品旋转角度</Label>
                    <div className="flex items-center gap-1.5">
                      <Input
                        id="insp-rot"
                        type="number"
                        step={90}
                        value={rotation}
                        onChange={(e) => setRotation(e.target.value)}
                        className="h-8 w-20 text-xs"
                      />
                      <div className="flex flex-1 gap-1">
                        {[0, 90, 180, 270].map((deg) => (
                          <button
                            key={deg}
                            type="button"
                            onClick={() => setRotation(String(deg))}
                            className="flex-1 cursor-pointer rounded-[var(--radius-sm)] border border-border-default bg-bg-surface py-1 text-[11px] text-text-secondary hover:bg-bg-subtle"
                          >
                            {deg}°
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                </>
              )}

              <div className="flex items-center justify-between gap-2 pt-1">
                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <Button variant="ghost" size="xs" disabled={saving} className="text-status-danger hover:bg-status-danger-soft">
                      <Trash2 className="h-3.5 w-3.5" />
                      删除
                    </Button>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>删除「{item.name}」？</AlertDialogTitle>
                      <AlertDialogDescription>
                        删除后该物品会从户型图移除。请核对引用此物品的场景和成员授权。
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel>取消</AlertDialogCancel>
                      <AlertDialogAction onClick={() => void onDelete(item.id)}>
                        确认删除
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>

                <Button variant="default" size="xs" disabled={saving} onClick={() => void save()}>
                  {saving ? '保存中…' : '保存属性'}
                </Button>
              </div>
            </div>
          ) : null}
        </section>
      ) : null}

      <MijiaBindingDialog
        onBound={onBound}
        item={bindingOpen ? item : null}
        onClose={() => setBindingOpen(false)}
        onSave={async (next) => {
          await onUpdate(item.id, { attrs: { ...(item.attrs ?? {}), binding: next } })
          setBindingOpen(false)
          toast.success('设备绑定已保存')
        }}
      />

      <HomekitBindingDialog
        item={homekitBindingOpen ? item : null}
        onClose={() => setHomekitBindingOpen(false)}
        onSave={async (next) => {
          await onUpdate(item.id, { attrs: { ...(item.attrs ?? {}), binding: next } })
          setHomekitBindingOpen(false)
          toast.success('HomeKit 绑定已保存')
        }}
      />
    </div>
  )
}
