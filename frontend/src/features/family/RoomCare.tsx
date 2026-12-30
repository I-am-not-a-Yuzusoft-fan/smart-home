import { useEffect, useMemo, useRef, useState } from 'react'
import { createMode, type Item, type ItemType, type SessionUser } from '../../api/client.ts'
import { accessSignal } from '../../api/sessionBoundary.ts'
import { Button } from '../../components/ui/button.tsx'
import { Input } from '../../components/ui/input.tsx'
import { useLiveStore } from '../../store/liveState.ts'
import { nightLight, nightRoute, protectRoom, roomTargets } from './care.ts'

type Props = { user: SessionUser; items: Item[]; types: ItemType[]; onCreated?: () => void }

export default function RoomCare({ user, items, types, onCreated }: Props) {
  const [room, setRoom] = useState('')
  const [minutes, setMinutes] = useState(60)
  const [chosen, setChosen] = useState<string[]>([])
  const [route, setRoute] = useState<string[]>([])
  const [name, setName] = useState('夜起路线')
  const [result, setResult] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [issue, setIssue] = useState('')
  const [sceneResult, setSceneResult] = useState('')
  const operation = useRef<AbortController | null>(null)
  const connected = useLiveStore((s) => s.connected)
  const byType = useMemo(() => new Map(types.map((t) => [t.key, t])), [types])
  const rooms = new Map<string, string>()
  for (const it of items) {
    if (it.roomHash && it.kind === 'device' && it.roomName) rooms.set(it.roomHash, it.roomName)
  }
  const targets = roomTargets(user, items, byType, room)
  const included = targets.filter(({ item }) => chosen.includes(item.id))
  const lamps = items.filter((it) => nightLight(it, byType.get(it.typeKey)))
  const selected = route.map((id) => lamps.find((lamp) => lamp.id === id)).filter((it): it is Item => !!it)
  useEffect(() => () => operation.current?.abort(), [connected])

  async function protect() {
    if (busy || !included.length || !connected) return
    setBusy(true)
    setResult([])
    const controller = new AbortController()
    operation.current = controller
    try {
      const signal = AbortSignal.any([controller.signal, accessSignal()])
      setResult(await protectRoom(included, minutes, signal))
    } finally { operation.current = null; setBusy(false) }
  }

  async function save() {
    if (busy || !selected.length || selected.length !== route.length || !connected || user.role !== 'admin') return
    setBusy(true)
    setIssue('')
    setSceneResult('')
    try {
      const mode = await createMode(nightRoute(name, selected, byType))
      setSceneResult('已创建「' + mode.name + '」。请在家庭场景中预览后执行。')
      setRoute([])
      onCreated?.()
    } catch (e) {
      setIssue(e instanceof Error ? e.message : '保存结果待核实，请先查看场景列表。')
    } finally { setBusy(false) }
  }

  if (user.policy?.restricted) return null
  return (
    <div className="space-y-5">
      {!connected && <p role="status" className="text-status-warning">等待同步，暂不能设置保护或保存路线。</p>}
      <section className="space-y-2.5">
        <h3 className="font-semibold">午睡、夜班补觉或会议</h3>
        <p className="text-xs leading-relaxed text-text-secondary">暂时保护所选设备的可用功能，阻止其他成员或普通自动化更改。不会开关设备，也不会覆盖已有的更长保护。</p>
        {!rooms.size ? <p className="text-text-muted">请先为设备分配房间。</p> : (
          <fieldset disabled={busy} className="space-y-3">
            <div className="flex flex-wrap gap-2">
              <label className="grid min-w-0 flex-1 gap-1">房间
                <select className="min-h-10 rounded-md border border-border-default bg-bg-surface px-2"
                  value={room} onChange={(e) => { setRoom(e.target.value); setChosen([]); setResult([]) }}>
                  <option value="">请选择</option>
                  {[...rooms].map(([hash, title]) => <option value={hash} key={hash}>{title}</option>)}
                </select>
              </label>
              <label className="grid gap-1">从现在起
                <select className="min-h-10 rounded-md border border-border-default bg-bg-surface px-2"
                  value={minutes} onChange={(e) => { setMinutes(+e.target.value); setResult([]) }}>
                  {[15, 30, 60, 90, 120, 240, 480, 720].map((n) => <option key={n} value={n}>{n} 分钟</option>)}
                </select>
              </label>
            </div>
            {room && !targets.length && <p className="text-xs text-text-muted">该房间没有可用的保护项。门锁和插座不提供使用保护。</p>}
            {!!targets.length && (
              <>
                <div className="space-y-1 rounded-md bg-bg-subtle p-2">
                  {targets.map(({ item, capabilities }) => <label key={item.id} className="flex min-h-10 items-center gap-2">
                    <input type="checkbox" checked={chosen.includes(item.id)} onChange={(e) => {
                      setChosen(e.target.checked ? [...chosen, item.id] : chosen.filter((id) => id !== item.id))
                      setResult([])
                    }} />
                    <span className="break-words">{item.name} <span className="text-xs text-text-muted">{capabilities.map((c) => c.name).join('、')}</span></span>
                  </label>)}
                </div>
                <Button disabled={!included.length || !connected} onClick={() => void protect()}>确认保护 {included.length} 台 · {minutes} 分钟</Button>
              </>
            )}
          </fieldset>
        )}
        {busy && operation.current && !operation.current.signal.aborted && <div role="status" className="space-y-1 text-xs">
          <p>正在设置。关闭页面将停止后续设置，已生效的保护保留。</p>
          <Button variant="outline" onClick={() => operation.current?.abort()}>停止剩余设置</Button>
        </div>}
        {!!result.length && <div className="space-y-1 text-xs" role="status">
          <p>已生效的保护可在对应设备详情查看、续时或解除。</p>
          {result.map((item, index) => <p key={index} className="break-words text-text-secondary">{item}</p>)}
        </div>}
      </section>
      {user.role === 'admin' && <section className="space-y-2.5 border-t border-border-default pt-4">
        <h3 className="font-semibold">低亮夜起路线 · 仿真</h3>
        <p className="text-xs leading-relaxed text-text-secondary">按行走顺序选择灯。仅在关灯时先调至 8% 亮度，支持时设为 2700 K，再开启。各灯间隔 1 秒，保持点亮直到手动关闭。真实灯具未验证低亮启动。</p>
        {!lamps.length ? <p className="text-text-muted">暂无支持低亮启动且已分配房间的仿真灯。</p> :
          <fieldset className="space-y-2" disabled={busy}>
            <label className="grid gap-1">场景名称<Input value={name} onChange={(e) => setName(e.target.value)} /></label>
            <div className="grid gap-1.5 sm:grid-cols-2">
              {lamps.map((lamp) => {
                const position = route.indexOf(lamp.id)
                return <Button key={lamp.id} variant={position >= 0 ? 'soft' : 'outline'} aria-pressed={position >= 0}
                  className="h-auto min-h-10 whitespace-normal break-words text-left" onClick={() => {
                    setRoute(position >= 0 ? route.filter((id) => id !== lamp.id) : [...route, lamp.id])
                    setSceneResult('')
                  }}>{position >= 0 && position + 1 + '. '}{lamp.roomName} · {lamp.name}</Button>
              })}
            </div>
            <Button disabled={!connected || !name.trim() || !selected.length || route.length !== selected.length} onClick={() => void save()}>保存路线，不立即点灯</Button>
          </fieldset>}
        {sceneResult && <p role="status" className="text-status-success">{sceneResult}</p>}
        {issue && <p role="alert" className="text-status-danger">{issue}</p>}
      </section>}
    </div>
  )
}
