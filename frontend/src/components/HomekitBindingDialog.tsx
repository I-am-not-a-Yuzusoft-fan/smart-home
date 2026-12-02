import { CheckCircle2, KeyRound, PlugZap, XCircle } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import {
  pairHomekitItem,
  probeItem,
  type DeviceProbeResult,
  type HomekitBinding,
  type Item,
} from '../api/client.ts'
import { homekitBindingOf } from '../features/device/binding.ts'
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
  onSave: (binding: HomekitBinding) => Promise<void>
}

/**
 * HomeKit 配件接入：IP/配件名/ID + 一次性设置码。
 *
 * 设置码只在配对请求中使用，不写入 attrs/数据库/日志；配对密钥由后端本地 store 保存。
 */
export default function HomekitBindingDialog({ item, onClose, onSave }: Props) {
  const [binding, setBinding] = useState<HomekitBinding>({ accessoryId: '', name: '', ip: '' })
  const [setupCode, setSetupCode] = useState('')
  const [probe, setProbe] = useState<DeviceProbeResult | null>(null)
  const [testing, setTesting] = useState(false)
  const [pairing, setPairing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const probeSeq = useRef(0)
  const inFlight = useRef(0)

  useEffect(() => {
    if (!item) return
    probeSeq.current += 1
    setBinding(homekitBindingOf(item))
    setSetupCode('')
    setProbe(null)
    setError(null)
    setTesting(false)
    setPairing(false)
    setSaving(false)
  }, [item?.id])

  if (!item) return null
  const itemID = item.id
  const hasIP = binding.ip.trim() !== ''
  const codeReady = setupCode.replace(/\D/g, '').length === 8
  const busy = testing || pairing || saving
  // 测试成功即代表已配对；保存时写入 paired 标记。
  const canSave = hasIP && probe?.ok === true && !busy

  function updateField(key: keyof HomekitBinding, value: string) {
    probeSeq.current += 1
    setBinding((current) => ({ ...current, [key]: value }))
    setProbe(null)
    setError(null)
  }

  async function testConnection(next: HomekitBinding = binding) {
    if (next.ip.trim() === '') {
      setError('请先填写 IP 地址')
      return
    }
    const seq = ++probeSeq.current
    inFlight.current += 1
    setTesting(true)
    setError(null)
    try {
      const result = await probeItem(itemID, next)
      if (seq !== probeSeq.current) return
      setProbe(result)
      if (!result.ok && result.code === 'PAIRING_REQUIRED') {
        setError('配件尚未配对：请填写 8 位设置码后点「配对」。')
      }
    } catch (e) {
      if (seq !== probeSeq.current) return
      setProbe(null)
      setError(e instanceof Error ? e.message : '连接测试失败')
    } finally {
      inFlight.current = Math.max(0, inFlight.current - 1)
      if (inFlight.current === 0) setTesting(false)
    }
  }

  async function pair() {
    if (!hasIP) {
      setError('请先填写 IP 地址')
      return
    }
    if (!codeReady) {
      setError('HomeKit 设置码必须是 8 位数字')
      return
    }
    setPairing(true)
    setError(null)
    try {
      const result = await pairHomekitItem(itemID, binding, setupCode)
      if (!result.ok) {
        setProbe(result)
        setError(result.message || '配对失败')
        return
      }
      // 配对成功后立即用同一份 binding 做一次探测；设置码不再保留。
      setSetupCode('')
      await testConnection(binding)
    } catch (e) {
      setError(e instanceof Error ? e.message : '配对失败')
    } finally {
      setPairing(false)
    }
  }

  async function save() {
    if (!canSave) return
    setSaving(true)
    setError(null)
    try {
      // 测试成功即代表已配对；把非敏感标记一起保存，前端据此决定是否展示控制。
      await onSave({ ...binding, paired: true })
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
          <DialogTitle>{item.name} · HomeKit 接入</DialogTitle>
          <DialogDescription>
            填写配件 IP（可再填配件名/ID 精确匹配），输入一次 8 位设置码完成配对。设置码不会保存或回显。
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor="homekit-ip">IP 地址</Label>
            <Input
              id="homekit-ip"
              value={binding.ip}
              placeholder="192.168.4.2"
              disabled={busy}
              onChange={(e) => updateField('ip', e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="homekit-name">配件名称（可选）</Label>
            <Input
              id="homekit-name"
              value={binding.name}
              placeholder="家庭 App 里显示的配件名"
              disabled={busy}
              onChange={(e) => updateField('name', e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="homekit-accessory-id">配件 ID（可选）</Label>
            <Input
              id="homekit-accessory-id"
              value={binding.accessoryId}
              placeholder="HAP TXT id"
              disabled={busy}
              onChange={(e) => updateField('accessoryId', e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="homekit-code">HomeKit 设置码</Label>
            <Input
              id="homekit-code"
              type="password"
              inputMode="numeric"
              autoComplete="one-time-code"
              value={setupCode}
              placeholder="8 位数字"
              disabled={busy}
              onChange={(e) => {
                setSetupCode(e.target.value)
                setError(null)
              }}
            />
            <p className="text-[11px] text-text-muted">
              设置码只在配对请求中使用；配对密钥保存到本地未入库 store（HOMEKIT_PAIRING_STORE）。
            </p>
          </div>

          <p className="rounded-[var(--radius-sm)] border border-border-default bg-bg-subtle/50 px-2.5 py-2 text-[11px] leading-relaxed text-text-muted">
            首次接入：填 IP/设置码 → 点「配对」→ 测试通过后保存绑定。门外网段或 AP 隔离会导致 mDNS 发现失败。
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
                {probe.ok ? 'HomeKit 配件可用' : `连接失败${probe.code ? `（${probe.code}）` : ''}`}
                {probe.message ? `：${probe.message}` : ''}
              </span>
            </div>
          ) : null}

          <div className="flex flex-wrap justify-end gap-2 pt-1">
            <Button variant="soft" size="sm" onClick={onClose} disabled={busy}>
              取消
            </Button>
            <Button variant="soft" size="sm" onClick={() => void pair()} disabled={!hasIP || !codeReady || busy}>
              <KeyRound className="h-3.5 w-3.5" />
              {pairing ? '配对中…' : '配对'}
            </Button>
            <Button variant="soft" size="sm" onClick={() => void testConnection()} disabled={!hasIP || busy}>
              <PlugZap className="h-3.5 w-3.5" />
              {testing ? '测试中…' : '测试连接'}
            </Button>
            <Button size="sm" onClick={() => void save()} disabled={!canSave}>
              {saving ? '保存中…' : '保存绑定'}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
