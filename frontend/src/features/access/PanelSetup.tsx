import { useState } from 'react'
import { Lightbulb, Monitor } from 'lucide-react'
import { ApiError, request, type Item, type ItemType } from '../../api/client.ts'
import { Button } from '../../components/ui/button.tsx'

export function eligibleLights(items: Item[], types: ItemType[]) {
  const keys = new Set(types.filter((t) => t.builtin && t.driver === 'simulator' &&
    ['ceiling_light', 'lamp', 'desk_lamp', 'light_strip'].includes(t.key)).map((t) => t.key))
  return items.filter((item) => item.kind === 'device' && item.roomHash && item.roomName &&
    keys.has(item.typeKey) && (!item.attrs || !('binding' in item.attrs)) && (!item.status || item.status === 'normal'))
}

type Props = {
  items: Item[]
  types: ItemType[]
  close: () => void
  pending: boolean
  setPending: (value: boolean) => void
  signedOut: () => void
}
type Pairing = { code: string; expiresAt: string; panelUntil: string }
const showTime = (time: string) => new Date(time).toLocaleString('zh-CN', { hour12: false })

export default function PanelSetup({ items, types, close, pending, setPending, signedOut }: Props) {
  const [pair, setPair] = useState(false)
  const [ids, setIds] = useState<string[]>([])
  const [minutes, setMinutes] = useState(30)
  const [error, setError] = useState('')
  const [code, setCode] = useState<Pairing>()
  const lamps = eligibleLights(items, types)
  const selected = lamps.filter((lamp) => ids.includes(lamp.id))

  async function submit() {
    if (pending || !selected.length || selected.length !== ids.length) return
    setPending(true)
    setError('')
    try {
      const result = await request<Pairing>('/api/household/panels', {
        method: 'POST', body: JSON.stringify({ items: selected.map((lamp) => lamp.id), minutes, pair, control: !pair }),
        signal: AbortSignal.timeout(10_000),
      })
      if (pair) setCode(result)
      else {
        signedOut()
        window.location.replace('/')
      }
    } catch (err) {
      if (!pair && (!(err instanceof ApiError) || err.status >= 500)) {
        // A lost response can mean that the administrator's cookie was revoked.
        signedOut()
        window.location.replace('/')
        return
      }
      setError(err instanceof Error ? err.message : '授权结果未知，请先核对终端状态。')
    } finally { setPending(false) }
  }

  if (code) return (
    <div className="space-y-4 overflow-auto text-sm">
      <h3 className="text-base font-semibold">来客屏一次性配对码</h3>
      <p>在另一台设备的登录页选择「配对来客屏」，手动输入下方代码。请勿发到群聊。</p>
      <p className="break-all rounded-lg bg-bg-subtle p-4 text-center font-mono text-xl tracking-widest text-accent" role="status">{code.code.match(/.{1,4}/g)?.join(' ')}</p>
      <p className="text-text-secondary">配对码在本机时间 {showTime(code.expiresAt)} 到期。屏幕可查看至 {showTime(code.panelUntil)}，只能查看灯号与开关状态。</p>
      <p>已配对的屏幕可在成员列表单独移除。更换家庭绑定码会同步撤销待用的配对码。</p>
      <Button onClick={close}>返回成员列表</Button>
    </div>
  )
  return (
    <div className="min-h-0 space-y-4 overflow-auto pr-1 text-sm">
      <fieldset disabled={pending} className="space-y-3">
        <legend className="mb-2 font-semibold">设为临时共享屏</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          <Button variant={pair ? 'outline' : 'soft'} aria-pressed={!pair} onClick={() => setPair(false)}><Lightbulb className="size-4" />本机儿童灯光屏</Button>
          <Button variant={pair ? 'soft' : 'outline'} aria-pressed={pair} onClick={() => setPair(true)}><Monitor className="size-4" />另一台只读来客屏</Button>
        </div>
        <p className="leading-relaxed text-text-secondary">{pair
          ? '配对后只能看灯的编号和开关状态。请先得到房间使用者同意。'
          : '锁定会退出此浏览器的成人账号，只保留选中仿真灯的开关。恢复工作台必须重新登录。'}</p>
        <label className="flex flex-wrap items-center justify-between gap-2">有效时间
          <select className="rounded-md border border-border-default bg-bg-surface px-3 py-2" value={minutes} onChange={(e) => setMinutes(Number(e.target.value))}>
            {[15, 30, 60, 120, 240, 480, 720].map((n) => <option key={n} value={n}>{n < 60 ? n + ' 分钟' : n / 60 + ' 小时'}</option>)}
          </select>
        </label>
        <p className="text-xs text-text-muted">选择 1 至 12 盏已分房且未绑定的标准仿真灯。共享屏不会显示原名称和房间。最长有效时间取决于登录会话上限。</p>
        {lamps.length === 0 ? <p role="status">暂无符合条件的仿真灯。请先检查房间命名和灯具归属。</p> :
          <div className="divide-y divide-border-default rounded-md border border-border-default">
            {lamps.map((lamp) => {
              const slot = selected.indexOf(lamp)
              return <label key={lamp.id} className="flex min-h-11 cursor-pointer items-center gap-3 px-3 py-2">
                <input className="size-4 shrink-0" type="checkbox" checked={slot >= 0} disabled={slot < 0 && ids.length >= 12}
                  onChange={() => setIds((prev) => slot >= 0 ? prev.filter((id) => id !== lamp.id) : [...prev, lamp.id])} />
                <span className="min-w-0 flex-1 break-words">{lamp.roomName} · {lamp.name}</span>
                {slot >= 0 && <span className="text-xs text-accent">{slot + 1} 号灯</span>}
              </label>
            })}
          </div>}
      </fieldset>
      {error && <p role="alert" className="text-status-danger">{error}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" disabled={pending} onClick={close}>取消</Button>
        <Button disabled={pending || !selected.length || selected.length !== ids.length} onClick={() => void submit()}>
          {pending ? '核验中…' : pair ? '生成一次性配对码' : '确认锁定并退出成人账号'}
        </Button>
      </div>
    </div>
  )
}
