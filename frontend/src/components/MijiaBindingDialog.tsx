import { CheckCircle2, PlugZap, XCircle } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import {
  probeItem,
  type DeviceBinding,
  type DeviceProbeResult,
  type Item,
} from '../api/client.ts'
import { bindingComplete, mijiaBindingOf } from '../features/device/binding.ts'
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
  onSave: (binding: DeviceBinding) => Promise<void>
}

/**
 * 米家网络设备的接入/绑定对话框。
 *
 * 只收型号、deviceId、IP 三项非敏感信息；token 由本地未入库文件提供。
 * 必须先测试连接成功才能保存，避免把错误 IP/型号写进绑定。
 */
export default function MijiaBindingDialog({ item, onClose, onSave }: Props) {
  const [binding, setBinding] = useState<DeviceBinding>({ model: '', deviceId: '', ip: '' })
  const [probe, setProbe] = useState<DeviceProbeResult | null>(null)
  const [testing, setTesting] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // 探测是异步的：用序号丢弃“输入已变、旧响应才回来”的结果。
  const probeSeq = useRef(0)
  // 在途探测计数：旧请求结束后不能把新请求的“测试中”状态提前复位。
  const inFlight = useRef(0)

  useEffect(() => {
    if (!item) return
    probeSeq.current += 1
    setBinding(mijiaBindingOf(item))
    setProbe(null)
    setError(null)
    setTesting(false)
    setSaving(false)
  }, [item?.id])

  if (!item) return null
  const itemID = item.id

  const complete = bindingComplete(binding)
  const canSave = complete && probe?.ok === true && !testing && !saving

  function updateField(key: keyof DeviceBinding, value: string) {
    probeSeq.current += 1
    setBinding((current) => ({ ...current, [key]: value }))
    // 绑定改了，上一次测试结果就不再可信。
    setProbe(null)
    setError(null)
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
      // 测试期间改过字段：旧响应作废，避免“测试的是 A、保存的是 B”。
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

  return (
    <Dialog open onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{item.name} · 设备接入</DialogTitle>
          <DialogDescription>
            填写型号、device ID 与 IP，测试连接成功后保存绑定。token 只放本地未入库配置，不经过网页。
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor="mijia-model">型号</Label>
            <Input
              id="mijia-model"
              value={binding.model}
              placeholder="MJTD01YL"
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
              placeholder="192.168.1.20"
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
      </DialogContent>
    </Dialog>
  )
}
