import { createContext, lazy, Suspense, useCallback, useContext, useEffect, useEffectEvent, useState, type ReactNode } from 'react'
import { Bot } from 'lucide-react'
import { ApiError } from '../../api/client.ts'
import { Button } from '../../components/ui/button.tsx'
import { agentClient, type AgentUser, type Tick } from './client.ts'
import { newestTick } from './polling.ts'

const AgentPanel = lazy(() => import('./AgentPanel.tsx'))
const AgentContext = createContext<{ open: () => void; due: number } | null>(null)

export function AgentTrigger({ onSwitch }: { onSwitch?: () => void }) {
  const agent = useContext(AgentContext)
  if (!agent) return null
  const name = onSwitch ? '切换到 Agent' : 'Agent 助手'
  return <Button
    aria-label={name + (agent.due ? '，' + agent.due + ' 条提醒' : '')}
    title={name}
    className={onSwitch ? 'mx-3 mb-2' : 'relative'}
    size={onSwitch ? 'sm' : 'icon'}
    variant={onSwitch || agent.due ? 'soft' : 'ghost'}
    onClick={() => { onSwitch?.(); agent.open() }}
  >
    <Bot className="size-4" />
    {onSwitch && name}
    <span role="status" className={agent.due ? 'rounded-full bg-accent px-1.5 text-[11px] text-accent-foreground' +
      (onSwitch ? '' : ' absolute -right-1 -top-1') : 'sr-only'}>
      {agent.due > 0 && <>{agent.due}<span className="sr-only"> 条提醒</span></>}
    </span>
  </Button>
}

export type Workspace = { user: AgentUser; version: number; canDraw: boolean; onApplied: () => Promise<void> }
type Props = Workspace & { children: ReactNode; enabled: boolean }

export function AgentProvider({ user, enabled, children, ...props }: Props) {
  if (!enabled || !user.householdId || user.policy?.restricted) return <>{children}</>
  return <AgentScope key={[user.id, user.householdId, user.role, user.accessRevision, user.timeZone].join('/')} user={user} {...props}>
    {children}
  </AgentScope>
}

function AgentScope({ children, ...workspace }: Workspace & { children: ReactNode }) {
  const [shown, show] = useState(false)
  const [tick, setTick] = useState<Tick>()
  const publishTick = useCallback((next: Tick) => setTick(current => newestTick(current, next)), [])
  const [available, setAvailable] = useState(true)
  // Returning from a phone's file picker rechecks the session. A refreshed
  // user object for the same scope must not replace the local drawing draft.
  const [client] = useState(() => agentClient(workspace.user))
  // Opening the panel already fetches a fresh dashboard, including its due
  // count. Changing panel visibility or receiving the first poll response
  // must not restart the timer and immediately issue another network request.
  const needsPoll = useEffectEvent(() => shown || !tick || tick.poll)
  useEffect(() => {
    let live = true
    let pending = false
    async function refresh() {
      if (!live || pending || document.visibilityState === 'hidden') return
      pending = true
      try {
        const next = await client.tick()
        if (live) {
          publishTick(next)
          setAvailable(true)
        }
      } catch (e) {
        if (live && e instanceof ApiError && [401, 403, 404].includes(e.status)) {
          show(false)
          setTick(undefined)
          setAvailable(false)
        }
      } finally { pending = false }
    }
    void refresh()
    const timer = window.setInterval(() => { if (needsPoll()) void refresh() }, 60000)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      live = false
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [client, publishTick])
  return <AgentContext.Provider value={available ? { open: () => show(true), due: tick?.due ?? 0 } : null}>
    {children}
    {shown && <Suspense fallback={<div role="status" className="fixed inset-x-0 top-3 z-50 text-center">正在打开 Agent…</div>}>
      <AgentPanel {...workspace} client={client} tick={tick} onTick={publishTick} onClose={() => show(false)} />
    </Suspense>}
  </AgentContext.Provider>
}
