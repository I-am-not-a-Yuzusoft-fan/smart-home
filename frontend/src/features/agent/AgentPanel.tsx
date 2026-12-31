import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { Bell, BookOpen, PencilRuler, RefreshCw, ShieldCheck } from 'lucide-react'
import { ApiError } from '../../api/client.ts'
import { Button } from '../../components/ui/button.tsx'
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '../../components/ui/dialog.tsx'
import type { Workspace } from './AgentProvider.tsx'
import { errorText, timeText, type AgentClient, type Dashboard, type Tick } from './client.ts'
import AgentPermissions from './AgentPermissions.tsx'
import AgentMemory from './AgentMemory.tsx'
import AgentReminders from './AgentReminders.tsx'
import { dashboardSync } from './polling.ts'

const AgentTrace = lazy(() => import('./AgentTrace.tsx'))
const tabs = {
  reminders: ['今日提醒', Bell], memory: ['物品记忆', BookOpen],
  trace: ['识图建户', PencilRuler], tools: ['权限', ShieldCheck],
} as const
type Tab = keyof typeof tabs

type Props = Workspace & { client: AgentClient; tick?: Tick; onTick: (next: Tick) => void; onClose: () => void }
export type Actions = {
  data: Dashboard; client: AgentClient; busy: boolean
  accept: (next: Dashboard, initial?: boolean, notice?: string) => void
  change: (operation: () => Promise<Dashboard>, notice: string) => void
  run: (operation: () => Promise<void>, effect?: boolean) => void
}

export default function AgentPanel({ client, tick, onTick, onClose, user, ...workspace }: Props) {
  const [data, setData] = useState<Dashboard>()
  const [tab, setTab] = useState<Tab>('tools')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const pending = useRef(false)
  const attempted = useRef<Tick | undefined>(undefined)
  const live = useRef(true)
  const accept = useCallback((next: Dashboard, initial = false, notice?: string) => {
    if (!live.current) return
    if (notice) setMessage(notice)
    const due = next.items.filter(i => i.due).length
    const t = next.tools
    setData(next)
    onTick({ poll: t.enabled && t.reminders, due, revision: next.revision })
    if (!t.enabled) setTab('tools')
    else if (initial) setTab(due ? 'reminders' : t.inventory ? 'memory' : t.trace ? 'trace' : 'tools')
  }, [onTick])

  const run = useCallback(async (operation: () => Promise<void>, effect = false) => {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setMessage('')
    setError('')
    try {
      await operation()
    } catch (e) {
      if (live.current) {
        if (effect || e instanceof ApiError && [401, 403, 409].includes(e.status)) setData(undefined)
        const unknown = effect && (!(e instanceof ApiError) || e.status >= 500)
        setError(unknown ? '无法确认结果。请先刷新并核对现状，切勿重复提交。' : errorText(e))
      }
    } finally {
      pending.current = false
      if (live.current) setBusy(false)
    }
  }, [])
  const load = useCallback(() => run(async () => accept(await client.dashboard(), true)), [client, run, accept])
  useEffect(() => {
    live.current = true
    void load()
    return () => { live.current = false }
  }, [load])
  useEffect(() => {
    if (!data || !tick || busy) return
    const action = dashboardSync(data, tick, attempted.current)
    if (action === 'invalidate') {
      setData(undefined)
      setError('该账号的授权或记忆已在其他页面变更，请刷新。')
    } else if (action === 'refresh') {
      attempted.current = tick
      void run(async () => accept(await client.dashboard()))
    }
  }, [tick, busy, client, data, run, accept])
  const change: Actions['change'] = (operation, notice) => run(async () => {
    accept(await operation())
    if (live.current) setMessage(notice)
  })
  // Hide stale private content immediately, even if a pending read is still finishing.
  const actions = data && (!tick || tick.revision <= data.revision) ? { busy, data, client, change, run, accept } : null
  const admin = user.role === 'admin'
  const active = data?.tools.enabled && data.tools
  return <Dialog open onOpenChange={next => { if (!busy && !next) onClose() }}>
    <DialogContent className="flex max-h-[93dvh] w-[96vw] max-w-4xl flex-col gap-3 overflow-hidden p-4 sm:p-6"
      onInteractOutside={e => e.preventDefault()}>
      <div className="flex items-center gap-3 pr-8">
        <div className="min-w-0 flex-1">
          <DialogTitle>Agent 助手 <span className="ml-1 rounded bg-accent-soft px-2 py-0.5 text-xs text-accent">实验版</span></DialogTitle>
          <DialogDescription className="mt-1 break-words">
            {user.householdName || '当前家庭'} · {user.displayName || user.username}
            {data && ' · ' + timeText(data.now, data.zone) + ' ' + data.zone}
          </DialogDescription>
        </div>
        <Button size="sm" disabled={busy} onClick={load}><RefreshCw className="size-3.5" />刷新</Button>
      </div>
      {data && <nav aria-label="Agent 工具" className="flex gap-1 rounded-lg bg-bg-app p-1">
        {(Object.keys(tabs) as Tab[]).filter(k => k !== 'trace' || admin).map(k => {
          const [name, Icon] = tabs[k]
          const visible = k === 'tools' || active && (k === 'memory' ? active.inventory : active[k])
          return <button type="button" key={k} aria-pressed={tab === k} disabled={busy || !visible}
            title={visible ? name : '请先在权限中启用该工具'}
            className="flex min-w-0 flex-1 items-center justify-center gap-1 rounded-md py-2 text-xs font-medium text-text-secondary transition aria-pressed:bg-bg-surface aria-pressed:text-accent aria-pressed:shadow-sm disabled:opacity-50 sm:text-sm"
            onClick={() => { setTab(k); setError(''); setMessage('') }}>
            <Icon className="hidden size-4 sm:inline" />{name}{k === 'reminders' && !!tick?.due && ' ' + tick.due}
          </button>
        })}
      </nav>}
      {error && <div role="alert" className="text-sm text-status-danger">{error}</div>}
      <div aria-live="polite" className="text-xs text-accent empty:hidden">{busy ? '正在处理…' : message}</div>
      <div className="min-h-0 overflow-y-auto overscroll-contain text-sm">
        {actions && <>
          {tab === 'tools' && <AgentPermissions {...actions} key={actions.data.revision} admin={admin} />}
          {tab === 'memory' && active && active.inventory && <AgentMemory {...actions} />}
          {tab === 'reminders' && active && active.reminders && <AgentReminders {...actions} key={actions.data.revision} />}
          {tab === 'trace' && admin && active && active.trace && <Suspense fallback={<p>正在加载本机识图工具…</p>}>
            <AgentTrace {...actions} {...workspace} onApplied={async () => {
              if (!live.current) return
              await workspace.onApplied()
              if (live.current) onClose()
            }} />
          </Suspense>}
        </>}
      </div>
    </DialogContent>
  </Dialog>
}
