import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import type { Item, ItemType, Mode, SessionUser } from '../../api/client.ts'
import { accessSignal } from '../../api/sessionBoundary.ts'
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogHeader, AlertDialogTitle,
} from '../../components/ui/alert-dialog.tsx'
import { Button } from '../../components/ui/button.tsx'
import { useLiveStore } from '../../store/liveState.ts'
import { useNow } from '../control/useNow.ts'
import { usePendingCommands } from '../control/pending.ts'
import {
  canRunWhole, closeLamp, individualLamps, lampIssue, occupiedRooms, readLamp,
  type Choice, type DepartureResult, type Presence,
} from './departure.ts'
import { impactOf } from './modeImpact.ts'

type Props = {
  mode: Mode
  user: SessionUser
  items: Item[]
  types: Map<string, ItemType>
  running: boolean
  onRun: () => void
  onDismiss: () => void
}

export default function DepartureDialog({ mode, user, items, types, running, onRun, onDismiss }: Props) {
  const [presence, setPresence] = useState<Presence>('unknown')
  const [whole, setWhole] = useState(false)
  const [checked, setChecked] = useState<number[]>([])
  const [choices, setChoices] = useState<Record<string, Choice>>({})
  const [results, setResults] = useState<Record<string, DepartureResult>>({})
  const [busy, setBusy] = useState<string>()
  const request = useRef<AbortController | null>(null)
  const states = useLiveStore((s) => s.states)
  const connected = useLiveStore((s) => s.connected)
  const { byItem, conflicts } = usePendingCommands()
  const now = useNow(1000)
  const lamps = individualLamps(mode, items, types)
  const impact = impactOf(mode, items, types)
  const occupied = occupiedRooms(items, states, now)
  const occupiedKey = occupied.map((item) => item.id).join(',')
  const attempted = Object.keys(results).length > 0
  const paused = !connected || running || !!busy || !!user.policy?.restricted
  const ready = whole && !attempted && !paused && canRunWhole(presence, occupied, impact, checked)

  function reset(next: Presence) {
    setPresence(next)
    setWhole(false)
    setChoices({})
    setChecked([])
  }
  useEffect(() => {
    if (!connected || running) reset('unknown')
    return () => request.current?.abort()
  }, [connected, running])
  useEffect(() => {
    if (occupiedKey) reset('unknown')
  }, [occupiedKey])

  async function confirm(lamp: Item, readOnly = false) {
    const choice = choices[lamp.id]
    if (request.current || !connected || (!readOnly && (running || results[lamp.id] || !choice || whole))) return
    const controller = new AbortController()
    request.current = controller
    const signal = AbortSignal.any([controller.signal, accessSignal()])
    setBusy(lamp.id)
    try {
      const result = readOnly ? await readLamp(lamp.id) : await closeLamp({
        user, mode, types, presence, choice,
        current: () => {
          const live = useLiveStore.getState()
          return { connected: live.connected && !signal.aborted, states: live.states }
        },
      })
      setResults((previous) => ({ ...previous, [lamp.id]: result }))
    } finally {
      request.current = null
      setBusy(undefined)
    }
  }

  return (
    <AlertDialog open onOpenChange={(open) => { if (!open && !busy) onDismiss() }}>
      <AlertDialogContent className="max-h-[90dvh] w-[calc(100%-1rem)] max-w-lg space-y-4 overflow-auto p-4 text-sm">
        <AlertDialogHeader>
          <AlertDialogTitle>离家前核对 · {mode.name}</AlertDialogTitle>
          <AlertDialogDescription>系统无法判断谁在家。请先确认家人、宠物和照护需求，特别留意客厅、走廊等共享区域。</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogCancel className="m-0 min-h-11 w-full" disabled={!!busy} onClick={() => {
          if (!attempted) toast.info('本次个人出门，未更改任何设备。')
        }}>{attempted ? '结束核对，保留已执行的操作' : '仅我出门，不联动'}</AlertDialogCancel>
        {(!connected || running) && <p role="status" className="rounded-md bg-status-warning-soft p-2 text-status-warning">
          {!connected ? '已断开，选择已清除。恢复后先核对状态和日志。' : '另有场景在运行。请等它结束后重新核对。'}
        </p>}
        {!!occupied.length && <p role="status" className="rounded-md bg-status-warning-soft p-2 text-status-warning">
          近期有占用提示 · {occupied.map((s) => s.roomName || '房间不明').join('、')}。暂不执行全家离家，也不关闭相关照明。
        </p>}
        <fieldset disabled={paused} className="space-y-1">
          <legend className="font-medium">现在家中还有人吗？</legend>
          {([['unknown', '还不确定，先保留现状'], ['others', '还有人，只核对无人使用的灯'], ['empty', '已核实全家离开，照护需求已安排']] as const)
            .map(([value, label]) => <label key={value} className="flex min-h-11 cursor-pointer items-center gap-2">
              <input type="radio" name="departure-presence" checked={presence === value}
                onChange={() => reset(value)} />{label}
            </label>)}
        </fieldset>
        {presence === 'empty' && !attempted && (
          <div className="flex flex-wrap gap-2" role="group" aria-label="离家操作范围">
            {([false, true] as const).map((all) => <Button key={String(all)} disabled={paused || (all && !!occupied.length)}
              variant={all === whole ? 'soft' : 'outline'} aria-pressed={all === whole}
              onClick={() => { setWhole(all); setChecked([]); setChoices({}) }}>
              {all ? '核对完整场景' : '只关所选仿真灯'}
            </Button>)}
          </div>
        )}
        {!whole && (presence !== 'unknown' || attempted || busy) && (
          <section aria-label="单独关灯" className="space-y-2">
            <h3 className="font-medium">只关所选仿真灯</h3>
            <p className="text-xs leading-relaxed text-text-secondary">每盏灯单独确认，仅在核实无人使用后勾选，60 秒内有效。不启动场景，不操作空调、窗帘或真机。</p>
            {!lamps.length && <p className="text-sm">没有可单独确认的仿真灯。</p>}
            {lamps.map((lamp) => {
              const choice = choices[lamp.id]
              const result = results[lamp.id]
              const issue = byItem[lamp.id] ? '正在等待其他操作完成' : conflicts[lamp.id]
                ? '操作冲突，请先查看设备详情' : lampIssue(lamp, user, states, occupied, now, choice)
              const name = lamp.roomName + ' · ' + lamp.name
              return <div className="space-y-2 rounded-md border border-border-default p-3" key={lamp.id}>
                <p className="break-words font-medium">{name} · {result ? '关灯' : issue || '开启 → 关闭'}</p>
                {busy === lamp.id ? <p role="status">正在核对，请稍候…</p> : result ? (
                  <div role="status" className="space-y-2">
                    <p>{result.message}</p>
                    {result.uncertain && <>
                      <p>请先查设备详情与操作日志。已发出的命令可能生效，不会自动重发。</p>
                      <Button disabled={paused} onClick={() => void confirm(lamp, true)}>仅读取最新状态</Button>
                    </>}
                  </div>
                ) : (
                  <>
                    <label className="flex min-h-9 items-center gap-2">
                      <input type="checkbox" aria-label={'确认无人使用 ' + name} checked={!!choice}
                        disabled={paused || presence === 'unknown' || (!!issue && !choice)} onChange={(e) => {
                          const next = { ...choices }
                          if (e.target.checked) next[lamp.id] = { lamp, timestamp: states[lamp.id + ':on'].ts, at: now }
                          else delete next[lamp.id]
                          setChoices(next)
                        }} />我已确认这盏灯无人使用
                    </label>
                    {choice && <Button variant="default" disabled={paused || !!issue || presence === 'unknown'}
                      aria-label={'确认关闭 ' + name} onClick={() => void confirm(lamp)}>确认关闭此灯</Button>}
                  </>
                )}
              </div>
            })}
          </section>
        )}
        <section className="space-y-2" aria-label="原场景可能影响">
          <h3 className="font-medium">原场景可能影响{!whole && ' · 仅预览'}</h3>
          <p className="text-xs leading-relaxed text-text-secondary">
            {whole ? '请逐项勾选所有可能执行的动作。条件分支只按运行时情况执行，保护中的功能可能跳过。停止不会撤销已完成的步骤。'
              : '前提条件、分支、等待和前置步骤会影响执行顺序。这里只允许单独关闭没有这些依赖的标准仿真灯。'}
          </p>
          <ol className="divide-y divide-border-default rounded-md border border-border-default px-3">
            {impact.map((row, i) => (
              <li key={i}>
                <label className="flex min-h-10 items-center gap-2 py-1.5">
                  {whole && !row.delay && <input type="checkbox" disabled={paused || row.blocked} checked={checked.includes(i)}
                    onChange={(e) => setChecked(e.target.checked ? [...checked, i] : checked.filter((n) => n !== i))} />}
                  <span className="min-w-0 break-words">{row.conditional && '依条件 · '}{row.description}</span>
                </label>
              </li>
            ))}
          </ol>
          {!impact.length && <p>没有可执行步骤。</p>}
          {whole && <Button className="min-h-11 w-full" variant="default" disabled={!ready}
            onClick={() => {
              if (ready && !occupiedRooms(items, useLiveStore.getState().states, Date.now()).length) onRun()
            }}>确认全家离家并执行</Button>}
        </section>
      </AlertDialogContent>
    </AlertDialog>
  )
}
