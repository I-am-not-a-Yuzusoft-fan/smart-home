import { CheckCircle2, PlugZap, QrCode, RefreshCw, XCircle } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  bindMijiaItem,
  createMijiaQRSession,
  getMijiaQRSession,
  probeItem,
  type DeviceBinding,
  type DeviceProbeResult,
  type Item,
  type MijiaCloudRegion,
  type MijiaQRSessionSnapshot,
} from '../api/client.ts'
import { bindingComplete, mijiaBindingOf } from '../features/device/binding.ts'
import { filterMijiaDevices, MIJIA_REGIONS } from '../features/device/mijiaQr.ts'
import { Button } from './ui/button.tsx'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from './ui/dialog.tsx'
import { Input } from './ui/input.tsx'
import { Label } from './ui/label.tsx'

type Props = {
  item: Item | null
  onClose: () => void
  onBound: (id: string, binding: DeviceBinding) => void
  onSave: (binding: DeviceBinding) => Promise<void>
}

type TabMode = 'qr' | 'manual'

/**
 * 米家网络设备的接入/绑定对话框。
 *
 * 支持两种方式：
 * 1. 米家扫码导入：手机米家 App 扫码后选择局域网台灯，后端仅将所选设备的 token
 *    写入本地未入库凭据文件，自动保存非敏感 binding 并触发真实连接探测，用完即毁云端会话。
 * 2. 手动填写兜底：填写型号、deviceId、IP，测试连接成功后保存绑定。
 */
export default function MijiaBindingDialog({ item, onClose, onBound, onSave }: Props) {
  const [mode, setMode] = useState<TabMode>('qr')
  const [binding, setBinding] = useState<DeviceBinding>({ model: '', deviceId: '', ip: '' })
  const [probe, setProbe] = useState<DeviceProbeResult | null>(null)
  const [testing, setTesting] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // 扫码登录状态
  const [region, setRegion] = useState<MijiaCloudRegion>('cn')
  const [qrSession, setQrSession] = useState<MijiaQRSessionSnapshot | null>(null)
  const [qrLoading, setQrLoading] = useState(false)
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('')
  const [showAllDevices, setShowAllDevices] = useState(false)
  const [bindingQR, setBindingQR] = useState(false)

  // 探测是异步的：用序号丢弃“输入已变、旧响应才回来”的结果。
  const probeSeq = useRef(0)
  // 在途探测计数：旧请求结束后不能把新请求的“测试中”状态提前复位。
  const inFlight = useRef(0)

  useEffect(() => {
    if (!item) return
    probeSeq.current += 1
    const existing = mijiaBindingOf(item)
    setBinding(existing)
    setMode(bindingComplete(existing) ? 'manual' : 'qr')
    setProbe(null)
    setError(null)
    setTesting(false)
    setSaving(false)
    setQrSession(null)
    setQrLoading(false)
    setSelectedDeviceId('')
    setShowAllDevices(false)
    setBindingQR(false)
  }, [item?.id])

  // 扫码会话处于 pending 时每 2 秒轮询一次，关闭弹窗或切换状态自动清理。
  useEffect(() => {
    if (!item || !qrSession || qrSession.status !== 'pending') return
    let cancelled = false
    const timer = window.setInterval(async () => {
      try {
        const next = await getMijiaQRSession(qrSession.sessionId)
        if (cancelled) return
        setQrSession(next)
        if (next.status === 'ready' && next.devices && next.devices.length > 0) {
          const filtered = filterMijiaDevices(next.devices, false)
          if (filtered.visible.length > 0) {
            setSelectedDeviceId((prev) => prev || filtered.visible[0].deviceId)
          }
        }
      } catch (e) {
        if (cancelled) return
        setError(e instanceof Error ? e.message : '查询扫码状态失败')
        setQrSession((prev) => (prev ? { ...prev, status: 'failed' } : null))
      }
    }, 2000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [item?.id, qrSession?.sessionId, qrSession?.status])

  if (!item) return null
  const itemID = item.id

  const complete = bindingComplete(binding)
  const canSave = complete && probe?.ok === true && !testing && !saving

  function updateField(key: keyof DeviceBinding, value: string) {
    probeSeq.current += 1
    setBinding((current) => ({ ...current, [key]: value }))
    setProbe(null)
    setError(null)
  }

  async function startQRSession() {
    setQrLoading(true)
    setError(null)
    setProbe(null)
    setSelectedDeviceId('')
    try {
      const snap = await createMijiaQRSession(region)
      setQrSession(snap)
    } catch (e) {
      setError(e instanceof Error ? e.message : '获取米家登录二维码失败')
    } finally {
      setQrLoading(false)
    }
  }

  async function confirmQRBind() {
    if (!qrSession || qrSession.status !== 'ready' || !selectedDeviceId) return
    setBindingQR(true)
    setError(null)
    setProbe(null)
    try {
      const res = await bindMijiaItem(itemID, {
        sessionId: qrSession.sessionId,
        deviceId: selectedDeviceId,
      })
      setBinding(res.binding)
      setProbe(res.probe)
      setQrSession(null)
      // 扫码接口已保存绑定，探测失败时也要同步列表，避免再次 PATCH 覆盖新配置。
      onBound(itemID, res.binding)
      if (res.probe.ok) {
        toast.success('设备绑定已保存')
        onClose()
      } else {
        // 凭据与绑定已写入，但自动探测未通过：切到手动页方便用户核对 IP 重测。
        setMode('manual')
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : '米家扫码绑定失败')
    } finally {
      setBindingQR(false)
    }
  }

  async function testConnection() {
    if (!complete) {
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
    if (!canSave) return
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

  const deviceFilter = filterMijiaDevices(qrSession?.devices ?? [], showAllDevices)

  return (
    <Dialog open onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{item.name} · 米家局域网接入</DialogTitle>
          <DialogDescription>
            用手机米家 App 扫码选择台灯即可自动配置本地 token 并连接，或手动填写绑定信息。
          </DialogDescription>
        </DialogHeader>

        <div className="flex gap-1.5 rounded-[var(--radius-sm)] bg-bg-subtle p-1">
          <button
            type="button"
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
            onClick={() => {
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

        {mode === 'qr' ? (
          <div className="space-y-3">
            <div className="flex items-end gap-2">
              <div className="flex-1 space-y-1">
                <Label htmlFor="mijia-region">米家云区域</Label>
                <select
                  id="mijia-region"
                  value={region}
                  disabled={qrLoading || bindingQR}
                  onChange={(e) => {
                    setRegion(e.target.value as MijiaCloudRegion)
                    setQrSession(null)
                    setSelectedDeviceId('')
                    setError(null)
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
                onClick={() => void startQRSession()}
                disabled={qrLoading || bindingQR}
              >
                <RefreshCw className={`h-3.5 w-3.5 ${qrLoading ? 'animate-spin' : ''}`} />
                {qrLoading ? '生成中…' : qrSession ? '重新生成' : '获取二维码'}
              </Button>
            </div>

            {qrSession?.status === 'pending' && qrSession.qrImageDataUrl ? (
              <div className="flex flex-col items-center gap-2 rounded-[var(--radius-md)] border border-border-default bg-bg-subtle/40 p-4">
                <img
                  src={qrSession.qrImageDataUrl}
                  alt="米家扫码登录二维码"
                  className="h-44 w-44 rounded-[var(--radius-sm)] bg-white p-2 shadow-xs"
                />
                <p className="text-center text-xs font-medium text-text-primary">
                  请打开手机「米家 App」扫一扫确认登录
                </p>
                <p className="text-center text-[11px] text-text-muted">
                  正在等待扫码确认… 登录态仅驻留后端内存，绑定后立即销毁
                </p>
              </div>
            ) : null}

            {qrSession?.status === 'expired' || qrSession?.status === 'failed' ? (
              <div className="rounded-[var(--radius-sm)] border border-status-danger/25 bg-status-danger-soft px-3 py-2 text-xs text-status-danger">
                {qrSession.message || '二维码已失效，请点击「重新生成」重试'}
              </div>
            ) : null}

            {qrSession?.status === 'ready' ? (
              <div className="space-y-2">
                <div className="flex items-center justify-between text-[11px] text-text-muted">
                  <span>
                    请选择要绑定的台灯（共 {qrSession.devices?.length ?? 0} 台）
                  </span>
                  {deviceFilter.hiddenCount > 0 || showAllDevices ? (
                    <label className="flex cursor-pointer items-center gap-1 select-none text-text-primary">
                      <input
                        type="checkbox"
                        checked={showAllDevices}
                        onChange={(e) => setShowAllDevices(e.target.checked)}
                      />
                      显示全部设备
                    </label>
                  ) : null}
                </div>

                {deviceFilter.visible.length === 0 ? (
                  <p className="rounded-[var(--radius-sm)] border border-border-default bg-bg-subtle/40 px-3 py-3 text-center text-xs text-text-muted">
                    该区域账号下未发现可绑定设备，请确认区域选择正确后重新扫码。
                  </p>
                ) : (
                  <div className="max-h-52 space-y-1.5 overflow-y-auto pr-1">
                    {deviceFilter.visible.map((dev) => {
                      const active = selectedDeviceId === dev.deviceId
                      return (
                        <button
                          key={dev.deviceId}
                          type="button"
                          onClick={() => setSelectedDeviceId(dev.deviceId)}
                          className={`flex w-full items-start justify-between rounded-[var(--radius-sm)] border px-2.5 py-2 text-left transition ${
                            active
                              ? 'border-accent bg-accent/10'
                              : 'border-border-default bg-bg-surface hover:bg-bg-subtle/60'
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="truncate text-xs font-medium text-text-primary">
                              {dev.name || dev.model || dev.deviceId}
                            </div>
                            <div className="mt-0.5 truncate text-[11px] text-text-muted">
                              {dev.model} · ID {dev.deviceId}
                            </div>
                            <div className="text-[11px] text-text-muted">
                              IP {dev.ip || '无局域网 IP'}
                            </div>
                          </div>
                          <span
                            className={`ml-2 shrink-0 rounded-full px-1.5 py-0.5 text-[10px] ${
                              dev.online
                                ? 'bg-status-success-soft text-status-success'
                                : 'bg-bg-subtle text-text-muted'
                            }`}
                          >
                            {dev.online ? '在线' : '离线'}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>
            ) : null}

            <p className="rounded-[var(--radius-sm)] border border-border-default bg-bg-subtle/50 px-2.5 py-2 text-[11px] leading-relaxed text-text-muted">
              仅所选设备的 32 位 miIO token 会保存在本机未入库的 <code>.cache/mijia-credentials.json</code>，日常控制全走局域网 UDP 54321，不依赖云端。
            </p>

            {error ? (
              <p className="rounded-[var(--radius-sm)] border border-status-danger/25 bg-status-danger-soft px-2.5 py-2 text-[11px] text-status-danger">
                {error}
              </p>
            ) : null}

            <div className="flex justify-end gap-2 pt-1">
              <Button variant="soft" size="sm" onClick={onClose} disabled={bindingQR}>
                取消
              </Button>
              <Button
                size="sm"
                onClick={() => void confirmQRBind()}
                disabled={qrSession?.status !== 'ready' || !selectedDeviceId || bindingQR}
              >
                {bindingQR ? '绑定并探测中…' : '确认绑定并测试'}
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
              token 由本地未入库的 <code>MIJIA_CREDENTIALS_FILE</code> 提供（默认
              <code> .cache/mijia-credentials.json</code>），不会进入数据库、日志或页面。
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
              <Button variant="soft" size="sm" onClick={() => void testConnection()} disabled={!complete || testing || saving}>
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
  )
}
