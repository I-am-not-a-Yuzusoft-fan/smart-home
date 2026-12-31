import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { ApiError } from '../../api/client.ts'
import { Button } from '../../components/ui/button.tsx'
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '../../components/ui/dialog.tsx'
import type { Workspace } from './AgentProvider.tsx'
import { errorText, timeText, type AgentClient, type Dashboard, type Tick } from './client.ts'
import type { ChatRoute } from '../mascot/ChatModels.tsx'
import AgentPermissions from './AgentPermissions.tsx'
import ToolChat from './ToolChat.tsx'
import AgentMemory from './AgentMemory.tsx'
const Trace = lazy(() => import('./AgentTrace.tsx'))
import { dashboardSync, dashboardTick } from './polling.ts'

type Props = Workspace & {
  route?: ChatRoute
  onLock?: (busy: boolean) => void
  mode?: 'memory' | 'trace' | 'dot'
  client: AgentClient
  tick?: Tick
  onTick: (next: Tick) => void
  onClose: () => void
}
export type Actions = {
  data: Dashboard
  client: AgentClient
  busy: boolean
  accept: (next: Dashboard, initial?: boolean, notice?: string) => void
  change: (operation: () => Promise<Dashboard>, notice: string) => void
  run: (operation: () => Promise<void>, effect?: boolean) => void
}

export default function AgentPanel({ route, onLock, mode, client, tick, onTick, onClose, user, ...workspace }: Props) {
  const [data, setData] = useState<Dashboard>()
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    onLock?.(busy)
    return () => onLock?.(false)
  }, [busy, onLock])
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const pending = useRef(false)
  const attempted = useRef<Tick | undefined>(undefined)
  const live = useRef(true)
  const accept = useCallback(
    (next: Dashboard, initial = false, notice?: string) => {
      if (!live.current) return
      if (notice) setMessage(notice)
      setData(next)
      onTick(dashboardTick(next))
      if (initial) setMessage('')
    },
    [onTick],
  )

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
        if (effect || (e instanceof ApiError && [401, 403, 409].includes(e.status))) setData(undefined)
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
    return () => {
      live.current = false
    }
  }, [load])
  useEffect(() => {
    if (!data || !tick || busy) return
    const action = dashboardSync(data, tick, attempted.current)
    if (action === 'invalidate') {
      // Hide the old view immediately and re-read publication / permission changes.
      setData(undefined)
      if (attempted.current !== tick) {
        attempted.current = tick
        void load()
      } else setError('授权或任务已更新，请重新读取。')
    } else if (action === 'refresh') {
      attempted.current = tick
      void run(async () => accept(await client.dashboard()))
    }
  }, [tick, busy, client, data, run, accept, load])
  const change: Actions['change'] = (operation, notice) =>
    run(async () => {
      accept(await operation())
      if (live.current) setMessage(notice)
    })
  // Hide stale private content immediately, even if a pending read is still finishing.
  const actions = data && (!tick || tick.revision <= data.revision) ? { busy, data, client, change, run, accept } : null
  const admin = user.role === 'admin'
  if (mode)
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {actions &&
          (mode === 'dot' ? (
            <ToolChat onClose={onClose} route={route} actions={actions} workspace={{ ...workspace, user }} />
          ) : (
            <>
              <Button size="sm" variant="ghost" disabled={busy} onClick={onClose}>
                返回对话
              </Button>
              <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3 text-sm">
                {mode === 'memory' ? (
                  actions.data.tools.inventory ? (
                    <AgentMemory {...actions} />
                  ) : (
                    <p>请先开启物品读取权限。</p>
                  )
                ) : actions.data.tools.trace && actions.data.tools.enabled ? (
                  <Suspense fallback="正在加载…">
                    <Trace
                      {...actions}
                      {...workspace}
                      onApplied={async () => {
                        await workspace.onApplied()
                        onClose()
                      }}
                    />
                  </Suspense>
                ) : (
                  <p>精细描图需要开启识图建户权限。</p>
                )}
              </div>
            </>
          ))}
        <div role="status" className="shrink-0 bg-bg-subtle px-3 py-2 text-xs text-text-secondary empty:hidden">
          {busy ? '正在处理…' : message}
        </div>
        {(error || (!actions && !busy)) && (
          <div role="alert" className="m-2 space-y-2 text-xs text-text-primary">
            <p>{error || '授权已变化，请刷新。'}</p>
            <Button disabled={busy} size="sm" onClick={load}>
              重新读取
            </Button>
          </div>
        )}
      </div>
    )
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!busy && !next) onClose()
      }}
    >
      <DialogContent
        className="flex max-h-[93dvh] w-[96vw] max-w-5xl flex-col gap-3 overflow-hidden p-4 sm:p-6"
        onInteractOutside={(e) => e.preventDefault()}
      >
        <div className="flex items-center gap-3 pr-8">
          <div className="min-w-0 flex-1">
            <DialogTitle>
              智能助手与 Dot{' '}
              <span className="ml-1 rounded bg-accent-soft px-2 py-0.5 text-xs text-accent">工具权限</span>
            </DialogTitle>
            <DialogDescription className="mt-1 break-words">
              {user.householdName || '当前家庭'} · {user.displayName || user.username}
              {data && ' · ' + timeText(data.now, data.zone) + ' ' + data.zone}
            </DialogDescription>
          </div>
          <Button size="sm" disabled={busy} onClick={load}>
            <RefreshCw className="size-3.5" />
            刷新
          </Button>
        </div>
        <p className="text-xs leading-relaxed text-text-secondary">
          此处管理个人工具权限。请在智能管家聊天中发指令、接收提醒和确认操作。
        </p>
        {error && (
          <div role="alert" className="text-sm text-status-danger">
            {error}
          </div>
        )}
        <div aria-live="polite" className="text-xs text-accent empty:hidden">
          {busy ? '正在处理…' : message}
        </div>
        <div className="min-h-0 overflow-y-auto overscroll-contain text-sm pr-1">
          {actions && <AgentPermissions {...actions} key={actions.data.revision} admin={admin} />}
        </div>
      </DialogContent>
    </Dialog>
  )
}
