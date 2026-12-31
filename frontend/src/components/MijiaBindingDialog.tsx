import { CheckCircle2, PlugZap, QrCode, RefreshCw, XCircle } from 'lucide-react'
import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  bindMijiaItem,
  placeMijiaDevice,
  probeItem,
  type DeviceBinding,
  type DeviceProbeResult,
  type Item,
  type ItemType,
  type MijiaCloudDevice,
  type MijiaCloudRegion,
} from '../api/client.ts'
import { bindingComplete, mijiaBindingOf } from '../features/device/binding.ts'
import {
  bindingTargets,
  compatibleMijiaType,
  existingMijiaDevice,
  filterMijiaDevices,
  MIJIA_REGIONS,
  MIJIA_UNAVAILABLE,
  profilePlacement,
  validLanIp,
} from '../features/device/mijiaQr.ts'
import { useMijiaScan } from '../features/device/useMijiaScan.ts'
import { Button } from './ui/button.tsx'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from './ui/dialog.tsx'
import { Input } from './ui/input.tsx'
import { Label } from './ui/label.tsx'

import {
  buildMijiaPlacement,
  describeMijiaPlacement,
  draftAtDrop,
  resolveScannedType,
  type MijiaDraft,
  type MijiaDiscovery,
} from '../features/device/mijiaPlacement.ts'

const PlacementDialog = lazy(() => import('../features/plan/PlacementDialog.tsx'))

type Props = {
  item: Item | null
  mijiaAvailable?: boolean
  type?: ItemType
  discovery?: MijiaDiscovery
  onClose: () => void
  onBound: (id: string, binding: DeviceBinding) => void
  /** Only the inspector of an existing item supports manual connection. */
  onSave?: (binding: DeviceBinding) => Promise<void>
}

export default function MijiaBindingDialog(props: Props) {
  // Mounting the scan only while the dialog is open prevents stale credentials
  // or a previous item's selection from being reused on a new visit.
  if (!props.item && !props.discovery) return null
  if (props.mijiaAvailable === false) {
    // Do not mount the polling hook or any write action when transport is disabled.
    return (
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) props.onClose()
        }}
      >
        <DialogContent className="max-h-[92dvh] w-[calc(100%-1.5rem)] max-w-md overflow-y-auto p-4 sm:p-6">
          <DialogHeader>
            <DialogTitle>米家智能设备</DialogTitle>
            <DialogDescription>{MIJIA_UNAVAILABLE}</DialogDescription>
          </DialogHeader>
          <p className="text-sm leading-relaxed text-text-secondary">
            启用后可扫码核对型号和安装方式。台灯、温湿度计可放地面或桌面，门窗传感器可定位到门框或窗框旁，吸顶灯装在天花板。
          </p>
          <Button variant="soft" onClick={props.onClose}>
            取消
          </Button>
        </DialogContent>
      </Dialog>
    )
  }
  return <MijiaFlow key={props.item?.id ?? 'discovery'} {...props} />
}

function MijiaFlow({ item, type, discovery, onClose, onBound, onSave }: Props) {
  const [binding, setBinding] = useState(() => mijiaBindingOf(item))
  const [mode, setMode] = useState<'qr' | 'manual'>(() => (bindingComplete(binding) ? 'manual' : 'qr'))
  const [probe, setProbe] = useState<DeviceProbeResult | null>(null)
  const [testing, setTesting] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [choice, setChoice] = useState<MijiaCloudDevice>()
  const [targetId, setTargetId] = useState('')
  const [ip, setIp] = useState('')
  const [showAllDevices, setShowAllDevices] = useState(!!discovery)
  const scan = useMijiaScan()
  const { session: qrSession, region, loading: qrLoading } = scan
  const [bindingQR, setBindingQR] = useState(false)
  const probeSeq = useRef(0)
  const inFlight = useRef(0)
  const complete = bindingComplete(binding)
  const canSave = complete && probe?.ok === true && !testing && !saving && !!item && !!onSave
  const itemID = item?.id
  const deviceFilter = filterMijiaDevices(qrSession?.devices ?? [], showAllDevices)
  const selected = choice && deviceFilter.visible.includes(choice) ? choice : undefined
  const selectedType = discovery
    ? resolveScannedType(discovery, selected)
    : compatibleMijiaType(selected, type)
      ? type
      : undefined
  const identity = selected?.profile?.bindingMode === 'identity'
  const targets = bindingTargets(discovery?.items ?? [], selected, selectedType, discovery?.itemId)
  const target = discovery ? targets.find((t) => t.id === targetId) : item
  const existing = discovery && existingMijiaDevice(discovery.items, selected, discovery.itemId)
  const [placing, setPlacing] = useState(false)
  const [draft, setDraft] = useState<MijiaDraft>()
  const pending = draft ?? (discovery && selectedType ? draftAtDrop(discovery, selectedType) : undefined)
  const adding = targetId === 'new' && !!discovery && !discovery.itemId
  const payload =
    adding && selected && selectedType && pending && qrSession
      ? buildMijiaPlacement(qrSession.sessionId, selected, pending, ip)
      : undefined
  const canBind =
    qrSession?.status === 'ready' &&
    Date.parse(qrSession.expiresAt) > Date.now() &&
    !!selected &&
    !!selectedType &&
    !existing &&
    (adding
      ? !!payload
      : !identity &&
        target?.kind === 'device' &&
        target.typeKey === selectedType.key &&
        (validLanIp(selected.ip ?? '') || validLanIp(ip))) &&
    !bindingQR &&
    !qrLoading &&
    !discovery?.busy

  useEffect(() => {
    if (qrSession?.status !== 'ready') setPlacing(false)
  }, [qrSession?.status])

  function selectDevice(device?: MijiaCloudDevice) {
    setChoice(device)
    setTargetId(discovery?.itemId ?? (discovery?.point ? 'new' : ''))
    setDraft(undefined)
    setIp('')
    setError(null)
    setProbe(null)
  }

  function updateField(key: keyof DeviceBinding, value: string) {
    probeSeq.current += 1
    setBinding((current) => ({ ...current, [key]: value }))
    setProbe(null)
    setError(null)
  }

  async function confirmQRBind() {
    if (!canBind || !qrSession || !selected || Date.parse(qrSession.expiresAt) <= Date.now()) return
    if (discovery && !discovery.current()) {
      setError('画布已更新，请退出后重新选择绑定位置。')
      return
    }
    setBindingQR(true)
    setError(null)
    setProbe(null)
    try {
      if (discovery && payload) {
        const { item: saved, probe: status } = await placeMijiaDevice(payload)
        scan.committed()
        if (!discovery.reportInChat) {
          if (identity) toast.success('已关联米家设备，尚未接入实时读数。')
          else if (status.ok) toast.success('设备已添加并绑定。')
          else toast.warning('绑定已保存，连接测试未通过。请在物品详情中核对连接。')
        }
        await discovery.onComplete(saved, !identity && status.ok)
        return
      }
      if (!target || identity) return
      const res = await bindMijiaItem(target.id, {
        sessionId: qrSession.sessionId,
        deviceId: selected.deviceId,
        ...(!validLanIp(selected.ip ?? '') ? { ip: ip.trim() } : {}),
      })
      setBinding(res.binding)
      setProbe(res.probe)
      scan.committed()
      // A failed connection test does not undo a successful binding.
      onBound(target.id, res.binding)
      if (res.probe.ok && !discovery?.reportInChat) toast.success('设备绑定已保存')
      if (discovery) {
        if (!res.probe.ok && !discovery.reportInChat)
          toast.warning('绑定已保存，连接测试未通过。请在物品详情中核对连接。')
        await discovery.onComplete({ ...target, attrs: { ...target.attrs, binding: res.binding } }, res.probe.ok)
      } else if (res.probe.ok) onClose()
      else setMode('manual')
    } catch (e) {
      setError(e instanceof Error ? e.message : '米家扫码绑定失败')
    } finally {
      setBindingQR(false)
    }
  }

  async function testConnection() {
    if (!itemID || !complete) {
      setError('请先填写型号、device ID 与 IP')
      return
    }
    const seq = ++probeSeq.current
    const tested = { ...binding }
    inFlight.current += 1
    setTesting(true)
    setError(null)
    try {
      const result = await probeItem(itemID, tested)
      if (seq !== probeSeq.current) return
      setProbe(result)
    } catch (e) {
      if (seq !== probeSeq.current) return
      setProbe(null)
      setError(e instanceof Error ? e.message : '连接测试失败')
    } finally {
      inFlight.current = Math.max(0, inFlight.current - 1)
      if (inFlight.current === 0) setTesting(false)
    }
  }

  async function save() {
    if (!canSave || !onSave) return
    setSaving(true)
    setError(null)
    try {
      await onSave(binding)
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存绑定失败')
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      <Dialog
        open={!placing}
        onOpenChange={(open) => {
          if (!open && !bindingQR && !saving) onClose()
        }}
      >
        <DialogContent className="max-h-[92dvh] w-[calc(100%-1.5rem)] max-w-md overflow-y-auto p-4 sm:p-6">
          <DialogHeader>
            <DialogTitle className="break-words">{item ? item.name + ' · 米家设备接入' : '米家智能设备'}</DialogTitle>
            <DialogDescription className="leading-relaxed">
              {item
                ? '扫码核对型号，再绑定到这件画布物品。台灯用于局部照明，可放在地面、书桌或茶几上。'
                : '扫码后按型号识别用途与安装方式。台灯可放地面或桌面，壁挂机沿墙安装，吸顶灯装在天花板。扫码不会自动添加或绑定设备。'}
            </DialogDescription>
          </DialogHeader>
          {!!item && !!onSave && (
            <div className="flex gap-1.5 rounded-[var(--radius-sm)] bg-bg-subtle p-1">
              <button
                type="button"
                disabled={bindingQR || saving || testing}
                onClick={() => {
                  setMode('qr')
                  setError(null)
                }}
                className={`flex flex-1 items-center justify-center gap-1.5 rounded-[var(--radius-xs)] px-2.5 py-1.5 text-xs font-medium transition ${
                  mode === 'qr'
                    ? 'bg-bg-surface text-text-primary shadow-xs'
                    : 'text-text-muted hover:text-text-primary'
                }`}
              >
                <QrCode className="h-3.5 w-3.5" />
                米家扫码导入
              </button>
              <button
                type="button"
                disabled={bindingQR || saving || testing}
                onClick={() => {
                  scan.clear()
                  selectDevice()
                  setMode('manual')
                  setError(null)
                }}
                className={`flex flex-1 items-center justify-center gap-1.5 rounded-[var(--radius-xs)] px-2.5 py-1.5 text-xs font-medium transition ${
                  mode === 'manual'
                    ? 'bg-bg-surface text-text-primary shadow-xs'
                    : 'text-text-muted hover:text-text-primary'
                }`}
              >
                <PlugZap className="h-3.5 w-3.5" />
                手动填写
              </button>
            </div>
          )}
          {mode === 'qr' ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-end gap-2">
                <div className="min-w-0 flex-1 space-y-1">
                  <Label htmlFor="mijia-region">米家云区域</Label>
                  <select
                    id="mijia-region"
                    value={region}
                    disabled={qrLoading || bindingQR}
                    onChange={(e) => {
                      scan.clear(e.target.value as MijiaCloudRegion)
                      selectDevice()
                    }}
                    className="flex h-9 w-full rounded-[var(--radius-sm)] border border-border-default bg-bg-surface px-2.5 text-xs text-text-primary outline-none focus:border-accent"
                  >
                    {MIJIA_REGIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
                <Button
                  size="sm"
                  variant={qrSession ? 'soft' : 'default'}
                  onClick={() => {
                    selectDevice()
                    void scan.start()
                  }}
                  disabled={qrLoading || bindingQR}
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${qrLoading ? 'animate-spin' : ''}`} />
                  {qrLoading ? '生成中…' : qrSession ? '重新生成' : '获取二维码'}
                </Button>
              </div>

              {qrSession?.status === 'pending' && qrSession.qrImageDataUrl?.startsWith('data:image/png;base64,') ? (
                <div className="flex flex-col items-center gap-2 rounded-[var(--radius-md)] border border-border-default bg-bg-subtle/40 p-4">
                  <img
                    src={qrSession.qrImageDataUrl}
                    alt="米家扫码登录二维码"
                    className="h-44 w-44 rounded-[var(--radius-sm)] bg-white p-2 shadow-xs"
                  />
                  <p className="text-center text-xs font-medium text-text-primary">
                    请打开手机「米家 App」扫一扫确认登录
                  </p>
                  <p className="text-center text-[11px] text-text-muted">等待扫码确认。扫码后请核对设备名称与型号。</p>
                </div>
              ) : null}

              {qrSession?.status === 'expired' || qrSession?.status === 'failed' ? (
                <div className="rounded-[var(--radius-sm)] border border-status-danger/25 bg-status-danger-soft px-3 py-2 text-xs text-status-danger">
                  {qrSession.message || '二维码已失效，请点击「重新生成」重试'}
                </div>
              ) : null}

              {qrSession?.status === 'ready' && (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-text-muted">
                    <span>选择设备查看用途与安装方式（共 {qrSession.devices?.length ?? 0} 台）</span>
                    {!discovery && (deviceFilter.hiddenCount > 0 || showAllDevices) && (
                      <label className="flex cursor-pointer items-center gap-1 select-none text-text-primary">
                        <input
                          type="checkbox"
                          checked={showAllDevices}
                          disabled={bindingQR}
                          onChange={(e) => {
                            selectDevice()
                            setShowAllDevices(e.target.checked)
                          }}
                        />
                        显示全部设备
                      </label>
                    )}
                  </div>
                  {deviceFilter.visible.length === 0 ? (
                    <p className="rounded-md border border-border-default p-3 text-center text-xs text-text-muted">
                      该区域未发现设备，请确认所选地区与米家 App 一致。
                    </p>
                  ) : (
                    <div className="max-h-44 space-y-1.5 overflow-y-auto pr-1" aria-label="米家扫码设备">
                      {deviceFilter.visible.map((dev, index) => {
                        const active = selected === dev
                        return (
                          <button
                            key={dev.deviceId + ':' + index}
                            type="button"
                            disabled={bindingQR}
                            aria-pressed={active}
                            onClick={() => selectDevice(dev)}
                            className={
                              'flex w-full items-start justify-between rounded-md border px-2.5 py-2 text-left transition ' +
                              (active
                                ? 'border-accent bg-accent/10'
                                : 'border-border-default bg-bg-surface hover:bg-bg-subtle/60')
                            }
                          >
                            <span className="min-w-0">
                              <span className="block truncate text-xs font-medium">
                                {dev.name || dev.model || '未命名设备'}
                              </span>
                              <span className="mt-0.5 block truncate text-[11px] text-text-secondary">
                                {dev.profile?.category || '待识别'} · {dev.model || '缺少型号'} · 尾号{' '}
                                {dev.deviceId?.slice(-4) || '未知'}
                              </span>
                            </span>
                            <span
                              className={
                                'ml-2 shrink-0 rounded-full px-1.5 py-0.5 text-[10px] ' +
                                (dev.online
                                  ? 'bg-status-success-soft text-status-success'
                                  : 'bg-bg-subtle text-text-muted')
                              }
                            >
                              {dev.online ? '在线' : '离线'}
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  )}
                  {selected && (
                    <div
                      className="space-y-2 rounded-md border border-border-default bg-bg-subtle/50 p-3 text-xs leading-relaxed text-text-secondary"
                      aria-live="polite"
                    >
                      <p className="break-words font-medium text-text-primary">
                        {selected.profile?.category || '类别待核对'} · {selected.profile?.purpose || '暂时无法识别用途'}
                      </p>
                      <p>{profilePlacement(selected.profile)}</p>
                      {selectedType ? (
                        <>
                          <p>
                            画布占地 {selectedType.defaultWidth} × {selectedType.defaultDepth} 厘米
                          </p>
                          <p>
                            可用功能 ·{' '}
                            {selectedType.capabilities
                              .filter((c) => c.writable)
                              .map((c) => c.name)
                              .join('、') || '仅查看'}
                          </p>
                          {identity && <p>仅关联设备身份，暂未接入实时读数，也不会生成模拟数据。</p>}
                          {!identity && !validLanIp(selected.ip ?? '') && (
                            <label className="grid gap-1">
                              设备的局域网 IP
                              <Input
                                placeholder="例如 192.168.1.15"
                                disabled={bindingQR}
                                value={ip}
                                onChange={(e) => setIp(e.target.value)}
                              />
                              {ip && !validLanIp(ip) && <span>请在米家 App 中核对设备的局域网 IPv4 地址。</span>}
                            </label>
                          )}
                          {discovery ? (
                            existing ? (
                              <p>
                                这台设备已关联「{[existing.roomName, existing.name].filter(Boolean).join(' · ')}
                                」。如需调整，请在物品详情中核对。
                              </p>
                            ) : (
                              <>
                                {discovery.itemId ? (
                                  <p>
                                    {target
                                      ? (mijiaBindingOf(target).deviceId ? '更新同一设备的授权「' : '绑定到「') +
                                        [target.roomName, target.name].filter(Boolean).join(' · ') +
                                        '」'
                                      : '原物品已绑定或不在当前画布中，请返回核对。'}
                                  </p>
                                ) : (
                                  <>
                                    {targets.length > 0 && (
                                      <label className="grid gap-1">
                                        绑定到画布上的物品
                                        <select
                                          aria-label="绑定到画布上的物品"
                                          className="h-9 w-full min-w-0 rounded-md border border-border-default bg-bg-surface px-2 text-xs text-text-primary"
                                          value={adding ? 'new' : (target?.id ?? '')}
                                          disabled={bindingQR || discovery.busy}
                                          onChange={(e) => {
                                            setTargetId(e.target.value)
                                            setError(null)
                                          }}
                                        >
                                          <option value="">请选择同类未绑定物品</option>
                                          {pending && <option value="new">新物品 · {pending.name}</option>}
                                          {targets.map((t) => (
                                            <option key={t.id} value={t.id}>
                                              {t.roomName || '未分配房间'} · {t.name}（{Math.round(t.x)},{' '}
                                              {Math.round(t.y)}）
                                            </option>
                                          ))}
                                        </select>
                                      </label>
                                    )}
                                    {adding && pending && (
                                      <div className="rounded-md border border-border-default bg-bg-surface p-2">
                                        <p className="break-words font-medium text-text-primary">{pending.name}</p>
                                        <p>{describeMijiaPlacement(discovery, pending.placement)}</p>
                                      </div>
                                    )}
                                    <Button
                                      className="w-full"
                                      variant="soft"
                                      size="sm"
                                      disabled={bindingQR || discovery.busy}
                                      onClick={() => setPlacing(true)}
                                    >
                                      {adding && pending ? '调整名称或位置' : '放置新的' + selectedType.name}
                                    </Button>
                                    <p className="text-[11px] text-text-muted">
                                      确认绑定后才会写入画布，取消不会新增物品。
                                    </p>
                                  </>
                                )}
                              </>
                            )
                          ) : (
                            <p>
                              {bindingComplete(binding)
                                ? '确认将替换「' + item?.name + '」的现有绑定。'
                                : '绑定到「' + item?.name + '」。'}
                            </p>
                          )}
                        </>
                      ) : (
                        <p>
                          {!selected.profile
                            ? '缺少可核验的型号信息，暂不绑定。'
                            : selected.profile.bindable
                              ? '识别的设备与本次要绑定的物品或驱动不匹配。请选择对应型号，或取消后从米家智能设备入口添加。'
                              : selected.profile.reason || '可查看设备信息，暂不支持真机绑定。'}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              )}
              <p className="text-[11px] leading-relaxed text-text-muted">
                {identity
                  ? '扫码设备的类型由服务端核对。'
                  : '绑定会保存所选设备的连接信息并测试连接。设备密钥由服务端管理。'}
              </p>
              {(error || scan.error) && (
                <p
                  role="alert"
                  className="rounded-md border border-border-default bg-bg-subtle px-2.5 py-2 text-xs text-text-secondary"
                >
                  {error || scan.error}
                </p>
              )}
              <div className="flex flex-wrap justify-end gap-2 pt-1">
                <Button variant="soft" size="sm" onClick={onClose} disabled={bindingQR}>
                  取消
                </Button>
                <Button variant="default" size="sm" onClick={() => void confirmQRBind()} disabled={!canBind}>
                  {bindingQR ? '绑定中…' : identity ? '确认关联并放置' : '确认绑定并测试'}
                </Button>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="space-y-1">
                <Label htmlFor="mijia-model">型号</Label>
                <Input
                  id="mijia-model"
                  value={binding.model}
                  placeholder="yeelink.light.lamp4"
                  disabled={testing || saving}
                  onChange={(e) => updateField('model', e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="mijia-device-id">device ID</Label>
                <Input
                  id="mijia-device-id"
                  value={binding.deviceId}
                  placeholder="设备在局域网里的 device id"
                  disabled={testing || saving}
                  onChange={(e) => updateField('deviceId', e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="mijia-ip">IP 地址</Label>
                <Input
                  id="mijia-ip"
                  value={binding.ip}
                  placeholder="192.168.4.2"
                  disabled={testing || saving}
                  onChange={(e) => updateField('ip', e.target.value)}
                />
              </div>

              <p className="rounded-[var(--radius-sm)] border border-border-default bg-bg-subtle/50 px-2.5 py-2 text-[11px] leading-relaxed text-text-muted">
                手动连接需要服务端已配置此设备的凭据。首次绑定请优先使用米家扫码。
              </p>

              {error ? (
                <p className="rounded-[var(--radius-sm)] border border-status-danger/25 bg-status-danger-soft px-2.5 py-2 text-[11px] text-status-danger">
                  {error}
                </p>
              ) : null}

              {probe ? (
                <div
                  className={
                    probe.ok
                      ? 'flex items-start gap-2 rounded-[var(--radius-sm)] border border-status-success/25 bg-status-success-soft px-2.5 py-2 text-[11px] text-status-success'
                      : 'flex items-start gap-2 rounded-[var(--radius-sm)] border border-status-danger/25 bg-status-danger-soft px-2.5 py-2 text-[11px] text-status-danger'
                  }
                >
                  {probe.ok ? (
                    <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  )}
                  <span>
                    {probe.ok ? '连接成功' : `连接失败${probe.code ? `（${probe.code}）` : ''}`}
                    {probe.message ? `：${probe.message}` : ''}
                  </span>
                </div>
              ) : null}

              <div className="flex flex-wrap justify-end gap-2 pt-1">
                <Button variant="soft" size="sm" onClick={onClose} disabled={saving}>
                  取消
                </Button>
                <Button
                  variant="soft"
                  size="sm"
                  onClick={() => void testConnection()}
                  disabled={!complete || testing || saving}
                >
                  <PlugZap className="h-3.5 w-3.5" />
                  {testing ? '测试中…' : '测试连接'}
                </Button>
                <Button size="sm" onClick={() => void save()} disabled={!canSave}>
                  {saving ? '保存中…' : '保存绑定'}
                </Button>
              </div>
              {complete && probe?.ok === false ? (
                <p className="text-right text-[10px] text-text-muted">测试通过后才能保存绑定。</p>
              ) : null}
            </div>
          )}
        </DialogContent>
      </Dialog>
      {placing && discovery && selectedType && (
        <Suspense fallback={null}>
          <PlacementDialog
            type={selectedType}
            scale={discovery.scale}
            plan={discovery.plan}
            items={discovery.items}
            types={discovery.types}
            saving={discovery.busy}
            pendingBinding={{
              name: pending?.name ?? selectedType.name,
              x: pending?.placement.x,
              y: pending?.placement.y,
            }}
            onPlace={async (placement, name) => {
              setDraft({ placement, name })
              setTargetId('new')
              setError(null)
              return true
            }}
            onClose={() => setPlacing(false)}
          />
        </Suspense>
      )}
    </>
  )
}
