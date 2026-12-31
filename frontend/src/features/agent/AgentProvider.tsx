import { createContext, lazy, Suspense, useCallback, useContext, useEffect, useEffectEvent, useState, type ReactNode } from 'react'
import { Bot } from 'lucide-react'
import { ApiError, type Plan, type Item, type ItemType } from '../../api/client.ts'
import { Button } from '../../components/ui/button.tsx'
import { agentClient, type AgentUser, type Tick } from './client.ts'
import { newestTick } from './polling.ts'

import { KeyDialog } from '../mascot/ModelSettings.tsx'
const AgentPanel = lazy(() => import('./AgentPanel.tsx'))
export type AssistantScope = Workspace & { open: () => void; openModel: () => void; client: ReturnType<typeof agentClient>; tick?:Tick; publish:(t:Tick)=>void }
const AgentContext = createContext<AssistantScope | null>(null)

export const useAssistantScope = () => useContext(AgentContext)

export function AgentTrigger() {
  const agent = useContext(AgentContext)
  if (!agent) return null
  const name = '模型密钥'
  return <Button
    aria-label={name}
    title={name}
    className="relative"
    size="icon"
    variant="ghost"
    onClick={agent.openModel}
  >
    <Bot className="size-4" />
  </Button>
}

export type Workspace = {
  user: AgentUser
  version: number
  plan: Plan
  types: ItemType[]
  items: Item[]
  selected?: Item | null
  canDraw: boolean
  canEdit: boolean
  canUndo: boolean
  undoAgent: () => Promise<boolean>
  selectedWall?: string | null
  selectedRoom?: string | null
  selectedWalls?: string[]
  selectedItems?: string[]
  inspect: (id: string) => void
  openSchedules?: () => void
  openMijiaBinding?: (request:{itemId?:string;typeKey?:string;point?:{x:number;y:number};onFinish:(item?:Item,online?:boolean)=>void})=>void
  captureCanvas?: () => HTMLCanvasElement | undefined
  onApplied: (uncertain?: boolean, moved?: boolean, focusId?:string) => Promise<void>
}
type Props = Workspace & { children: ReactNode; enabled: boolean }

export function AgentProvider({ user, enabled, children, ...props }: Props) {
  if (!enabled || !user.householdId || user.policy?.restricted) return <>{children}</>
  return <AgentScope key={[user.id, user.householdId, user.role, user.accessRevision, user.timeZone].join('/')} user={user} {...props}>
    {children}
  </AgentScope>
}

function AgentScope({ children, ...workspace }: Workspace & { children: ReactNode }) {
  const [shown, show] = useState<false|'model'|'tools'>(false)
  const [tick, setTick] = useState<Tick>()
  const publishTick = useCallback((next: Tick) => setTick(current => newestTick(current, next)), [])
  const [available, setAvailable] = useState(true)
  // Returning from a phone's file picker rechecks the session. A refreshed
  // user object for the same scope must not reset the active conversation.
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
  return <AgentContext.Provider value={available ? { ...workspace, client, open: () => show("tools"), openModel: () => show("model"), tick, publish:publishTick } : null}>
    {children}
    {shown && <Suspense fallback={<div role="status" className="fixed inset-x-0 top-3 z-50 text-center">正在打开 Agent…</div>}>
      {shown==="model" ? <KeyDialog account={workspace.user.id} onClose={()=>show(false)}/> :
        <AgentPanel {...workspace} client={client} tick={tick} onTick={publishTick} onClose={() => show(false)} />}
    </Suspense>}
  </AgentContext.Provider>
}
