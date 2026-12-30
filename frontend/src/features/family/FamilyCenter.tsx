import { Bell, BellRing, RefreshCw } from 'lucide-react'
import { lazy, Suspense, useEffect, useState } from 'react'
import type { Item, ItemType, SessionUser } from '../../api/client.ts'
import { Button } from '../../components/ui/button.tsx'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog.tsx'
import { homeTime } from '../access/access.ts'
import { useNow } from '../control/useNow.ts'
import { actionsFor, pendingCount, readInbox, type Inbox } from './household.ts'

const QuietHours = lazy(() => import('./QuietHours.tsx'))
const InboxPanel = lazy(() => import('./InboxPanel.tsx'))
const RoomCare = lazy(() => import('./RoomCare.tsx'))

type Props = { user: SessionUser; items: Item[]; types: ItemType[]; onCreated?: () => void }
type View = 'inbox' | 'quiet' | 'care'

function HouseClocks({ zone }: { zone: string }) {
  const now = useNow()
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone
  return <>住宅 {homeTime(now, zone)} · {zone}{zone !== local && `　当地 ${homeTime(now, local)} · ${local}`}</>
}

export default function FamilyCenter({ user, items, types, onCreated }: Props) {
  const [view, setView] = useState<View>()
  const [box, setBox] = useState<Inbox>()
  const [issue, setIssue] = useState('')
  const [revision, setRevision] = useState(0)
  const visible = !user.policy?.expiresAt
  const zone = user.timeZone || 'Asia/Shanghai'
  const reload = () => setRevision((v) => v + 1)
  const events = box?.events ?? []
  const count = pendingCount(events)
  const urgent = events.filter((e) => !e.outgoing && e.kind === 'warning' && actionsFor(e).length).length

  useEffect(() => {
    if (!visible) return
    let timer: number | undefined
    let controller: AbortController | undefined
    const poll = async () => {
      const request = new AbortController()
      controller = request
      try {
        const result = await readInbox(AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]))
        if (!request.signal.aborted) {
          setBox(result)
          setIssue('')
        }
      } catch {
        if (!request.signal.aborted) setIssue('暂时无法同步站内消息，原有记录可能已过期。')
      }
      if (!request.signal.aborted) timer = window.setTimeout(poll, 30_000)
    }
    const stop = () => {
      controller?.abort()
      window.clearTimeout(timer)
    }
    const restart = () => {
      stop()
      if (!document.hidden) void poll()
    }
    restart()
    document.addEventListener('visibilitychange', restart)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', restart)
    }
  }, [visible, revision])
  if (!visible) return null

  return (
    <>
      <Button size="icon" variant="ghost" className="relative shrink-0" title="家庭消息、报平安与作息"
        aria-label={'家庭消息与作息' + (count ? '，' + count + ' 项待处理' : '')}
        onClick={() => { setView('inbox'); reload() }}>
        {urgent ? <BellRing className="h-4 w-4 text-status-danger" /> : <Bell className="h-4 w-4" />}
        {count > 0 && <span className="absolute -right-0.5 -top-0.5 min-w-4 rounded-full bg-status-danger px-1 text-[10px] leading-4 text-white">
          {count > 99 ? '99+' : count}
        </span>}
      </Button>
      <span role="alert" className="sr-only">{urgent ? `有 ${urgent} 条安全提醒待处理，请查看家庭消息。` : ''}</span>
      {view && <Dialog open onOpenChange={(open) => { if (!open) setView(undefined) }}>
        <DialogContent className="flex max-h-[92dvh] max-w-xl flex-col overflow-hidden p-4 sm:p-6">
          <DialogHeader>
            <DialogTitle>家庭消息与作息</DialogTitle>
            <DialogDescription><HouseClocks zone={zone} /></DialogDescription>
          </DialogHeader>
          <div className="flex shrink-0 flex-wrap gap-1.5">
            <Button size="sm" variant={view === 'inbox' ? 'soft' : 'ghost'} aria-pressed={view === 'inbox'} onClick={() => setView('inbox')}>消息{count ? ' · ' + count : ''}</Button>
            <Button size="sm" variant={view === 'quiet' ? 'soft' : 'ghost'} aria-pressed={view === 'quiet'} onClick={() => setView('quiet')}>安静时段</Button>
            {!user.policy?.restricted && <Button size="sm" variant={view === 'care' ? 'soft' : 'ghost'} aria-pressed={view === 'care'} onClick={() => setView('care')}>休息与夜起</Button>}
          </div>
          <div className="min-h-0 space-y-3 overflow-auto pr-1 text-sm">
            <Suspense fallback={<p role="status">正在读取…</p>}>
              {view === 'inbox' ? (
                <>
                  <div className="flex items-center justify-between gap-2 text-xs text-text-muted">
                    <span>仅站内通知，前台每 30 秒同步。关闭页面或断网后不保证送达。</span>
                    <Button size="icon" variant="ghost" aria-label="刷新消息" onClick={reload}><RefreshCw className="h-4 w-4" /></Button>
                  </div>
                  {issue && <p role="alert" className="text-status-danger">{issue}</p>}
                  {box ? <InboxPanel box={box} zone={zone} userId={user.id} refresh={reload} />
                    : !issue && <p role="status">正在读取家庭消息…</p>}
                </>
              ) : view === 'quiet' ? <QuietHours admin={user.role === 'admin'} people={box?.people ?? []} />
                : <RoomCare user={user} items={items} types={types} onCreated={onCreated} />}
            </Suspense>
          </div>
        </DialogContent>
      </Dialog>}
    </>
  )
}
