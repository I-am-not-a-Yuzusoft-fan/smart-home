import { RefreshCw, ShieldCheck } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { readSafety, updateSafety, type Capability, type Item, type ItemType, type SafetyStatus } from '../../api/client.ts'
import { Button } from '../../components/ui/button.tsx'
import { sensitive } from '../access/access.ts'
import { useNow } from './useNow.ts'

const origins = { manual: '手动控制', automation: '场景或自动化', device: '设备上报' }
const outcomes = { ok: '已确认', failed: '失败', timeout: '结果待核实', rejected: '已拒绝' }
const field = 'min-w-0 rounded-md border border-border-default bg-bg-surface px-2 py-1.5 text-xs'

type Props = {
  item: Item
  type: ItemType
  writable: Capability[]
  admin: boolean
  connected: boolean
  zone: string
  commandPending: boolean
}

export default function SafetyPanel({ item, type, writable, admin, connected, zone, commandPending }: Props) {
  const [monitor, setMonitor] = useState<SafetyStatus>()
  const [error, setError] = useState('')
  const [changeError, setChangeError] = useState('')
  const [saving, setSaving] = useState(false)
  const [target, setTarget] = useState('')
  const [minutes, setMinutes] = useState(30)
  const [release, setRelease] = useState('')
  const generation = useRef(0)
  const now = useNow()
  const virtual = type.driver === 'simulator' || !type.driver
  const pir = item.typeKey === 'sensor_pir'
  const selected = writable.find((c) => c.key === target) ?? writable[0]
  const holds = (monitor?.holds ?? []).filter((h) => Date.parse(h.until) > now)
  const pretty = (iso?: string) => iso ? new Date(iso).toLocaleString('zh-CN', {
    timeZone: zone, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }) : '暂无记录'

  const load = useCallback(async () => {
    const id = ++generation.current
    try {
      const latest = await readSafety(item.id)
      if (id === generation.current) { setMonitor(latest); setError('') }
    } catch (e) {
      if (id === generation.current) {
        setMonitor(undefined)
        setError(e instanceof Error ? e.message : '安全信息读取失败')
      }
    }
  }, [item.id])

  useEffect(() => {
    if (saving || !connected || commandPending) return
    void load()
    const timer = window.setInterval(() => { if (!document.hidden) void load() }, 30_000)
    return () => { ++generation.current; window.clearInterval(timer) }
  }, [connected, load, saving, commandPending])

  async function change(capabilityKey: string, duration: number, simulatedOccupied?: boolean) {
    if (saving || !connected || !capabilityKey) return
    setSaving(true)
    setRelease('')
    setChangeError('')
    try {
      const updated = await updateSafety(item.id, { capabilityKey, minutes: duration, simulatedOccupied })
      setMonitor(updated)
    } catch (e) {
      setChangeError(e instanceof Error ? e.message : '更改未完成，请核对设备状态。')
    } finally { setSaving(false) }
  }

  return (
    <section aria-label="使用保护与最近活动" className="space-y-2 rounded-md border border-border-default bg-bg-subtle/40 p-3 text-xs text-text-secondary">
      <div className="flex items-center justify-between gap-2">
        <h3 className="inline-flex items-center gap-1.5 font-semibold text-text-primary">
          <ShieldCheck className="h-4 w-4 text-accent" />使用保护与最近活动
        </h3>
        <Button size="xs" variant="ghost" aria-label="刷新保护与最近活动" onClick={() => { setChangeError(''); void load() }} disabled={saving || !connected}>
          <RefreshCw className="h-3.5 w-3.5" />
        </Button>
      </div>

      {virtual && <p>{pir ? '仿真占用只代表本区域，无法识别成员或判断全屋无人。' : '仿真设备，读数与回执仅供演练。'}</p>}
      {!connected && <p role="status" className="text-status-warning">同步中断，信息可能已过期。</p>}
      {error && <p role="alert" className="text-status-danger">{error}</p>}
      {changeError && <p role="alert" className="text-status-danger">{changeError}</p>}
      {monitor?.overheated && <p role="alert" className="font-semibold text-status-danger">设备报告过温。请核查设备并遵循厂商说明。</p>}

      {monitor?.manualOverrides?.filter((entry) => Date.parse(entry.until) > now).map((entry) => (
        <p key={entry.capabilityKey} className="text-status-warning">
          {type.capabilities.find((c) => c.key === entry.capabilityKey)?.name || '此功能'}已由手动接管，自动化预计暂停至 {pretty(entry.until)}。环境显著变化时可能提前解除。
        </p>
      ))}
      {holds.map((h) => (
        <div key={h.capabilityKey} className="space-y-1 rounded-md bg-accent-soft p-2">
          <p>{type.capabilities.find((c) => c.key === h.capabilityKey)?.name ?? '此功能'}由{h.mine ? '你' : '其他成员'}使用至 {pretty(h.until)}</p>
          {(admin || (h.mine && writable.some((c) => c.key === h.capabilityKey))) && <Button variant="outline" size="xs" disabled={saving || !connected}
            onClick={() => (!h.mine && release !== h.capabilityKey)
              ? setRelease(h.capabilityKey) : void change(h.capabilityKey, 0)}>
            {h.mine ? '提前解除' : release === h.capabilityKey ? '确认解除他人保护' : '解除保护'}
          </Button>}
        </div>
      ))}

      {((selected && !sensitive(item)) || (admin && pir)) && (
        <div className="space-y-2">
          <div className="flex gap-2">
            {!pir && <select aria-label="保护功能" value={selected.key} onChange={(e) => setTarget(e.target.value)} className={field + ' flex-1'}>
              {writable.map((c) => <option value={c.key} key={c.key}>{c.name}</option>)}
            </select>}
            <select aria-label="持续时间" value={minutes} onChange={(e) => setMinutes(Number(e.target.value))} className={field}>
              {[5, 15, 30, 60, 120, 240, 480, 720].map((v) => <option key={v} value={v}>{v < 60 ? v + ' 分钟' : v / 60 + ' 小时'}</option>)}
            </select>
          </div>
          {pir ? (
            <div className="flex flex-wrap gap-1.5">
              {[true, false].map((occupied) => (
                <Button key={String(occupied)} size="xs" variant="soft" disabled={saving || !connected}
                  onClick={() => void change('occupied', minutes, occupied)}>{occupied ? '模拟有人' : '模拟无人'}</Button>
              ))}
              {monitor?.simulatedUntil && Date.parse(monitor.simulatedUntil) > now && (
                <>
                  <Button size="xs" disabled={saving || !connected} onClick={() => void change('occupied', 0, false)}>恢复自动</Button>
                  <p>模拟{monitor.simulatedOccupied ? '有人' : '无人'}至 {pretty(monitor.simulatedUntil)}</p>
                </>
              )}
            </div>
          ) : (
            <>
              <Button className="w-full" size="sm" variant="soft" disabled={!connected || saving || !monitor || holds.some((h) => h.capabilityKey === selected.key && !h.mine)}
                onClick={() => void change(selected.key, minutes)}>
                {holds.some((h) => h.capabilityKey === selected.key && h.mine) ? '重新计时' : '标记正在使用'}
              </Button>
              <p className="leading-relaxed text-text-muted">选中功能将暂时阻止其他成员和普通场景操作。住宅时区 {zone}。</p>
            </>
          )}
        </div>
      )}

      {monitor && (
        <details>
          <summary className="cursor-pointer py-1 font-semibold text-accent">
            最近指令{monitor.inProgress ? ' · 等待回执' : monitor.lastResult ? ' · ' + outcomes[monitor.lastResult] : ' · 暂无记录'}
          </summary>
          <dl className="space-y-1 py-1">
            {[
              ['来源', monitor.lastSource ? origins[monitor.lastSource] : '未知'],
              ['发起', pretty(monitor.lastAttemptAt)], ['确认', pretty(monitor.lastConfirmedAt)],
              ['主动采样', pretty(monitor.lastPollAt)], ['成功读取', pretty(monitor.lastReadAt)], ['数值变化', pretty(monitor.lastChangedAt)],
            ].map(([name, detail]) => <div key={name} className="flex flex-wrap justify-between gap-1"><dt>{name}</dt><dd>{detail}</dd></div>)}
          </dl>
          {monitor.lastError && <p className="break-words text-status-warning">{monitor.lastError}</p>}
        </details>
      )}
      {!virtual && (
        <p className="leading-relaxed text-text-muted">
          设备内部温度{monitor?.deviceTemperature == null ? '无法测得' : `为 ${monitor.deviceTemperature} ℃（采样 ${pretty(monitor.deviceTemperatureAt)}）`}。灯具色温和室温无法反映设备过热。关闭页面或断网后不保证持续监测。
        </p>
      )}
    </section>
  )
}
