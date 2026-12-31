import { useState } from 'react'
import { Button } from '../../components/ui/button.tsx'
import { Badge } from '../../components/ui/badge.tsx'
import {
  actionsFor, pauseCheckIn, postMessageToMember, setMessageStatus,
  type Inbox, type MessageKind, type MessageStatus,
} from './household.ts'

const statusLabel: Record<MessageStatus, string> = {
  sent: '已发送 · 未确认', delivered: '已送达', accepted: '已接手', resolved: '已处理', withdrawn: '已撤回',
}
const actionLabel: Partial<Record<MessageStatus, string>> = {
  delivered: '我已看到', accepted: '我来接手', resolved: '标为已处理', withdrawn: '撤回',
}
const kindLabel = { arrived: '我到家了', safe: '我平安', warning: '安全提醒' }
type Props = { box: Inbox; zone: string; userId: string; refresh: () => void }

export default function InboxPanel({ box, zone, userId, refresh }: Props) {
  const [to, setTo] = useState('')
  const [kind, setKind] = useState<MessageKind>()
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [failure, setFailure] = useState('')
  const people = (box.people ?? []).filter((p) => p.id !== userId)
  const target = people.find((p) => p.id === to)

  async function perform(action: () => Promise<void>, success: string) {
    if (busy) return
    setFailure('')
    setNotice('')
    setBusy(true)
    setKind(undefined)
    try {
      await action()
      setNotice(success)
      refresh()
    } catch (e) {
      setFailure(!navigator.onLine ? '网络已断开，未能确认送达。不会自动重发。' :
        e instanceof Error ? e.message + ' 请先刷新核对结果。' : '结果未知，请核对消息。')
    } finally { setBusy(false) }
  }

  return (
    <div className="space-y-4 text-sm">
      <section className="space-y-2 rounded-lg border border-border-default bg-bg-subtle/50 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold">向家人报平安</h3>
          <Button size="sm" variant="outline" disabled={busy}
            onClick={() => void perform(() => pauseCheckIn(!box.paused), box.paused ? '已恢复主动发送。' : '已暂停主动发送。')}>
            {box.paused ? '恢复发送' : '暂停发送'}
          </Button>
        </div>
        {box.paused ? <p>已暂停主动发送。仍可接收站内提醒。</p>
          : people.length === 0 ? <p className="text-text-muted">还没有可接收消息的家人。</p>
            : <fieldset disabled={busy} className="space-y-2">
              <label className="grid gap-1 text-xs">仅发送给
                <select value={target?.id ?? ''} className="min-h-10 w-full rounded-md border border-border-default bg-bg-surface px-2 text-sm"
                  onChange={(e) => { setTo(e.target.value); setKind(undefined) }}>
                  <option value="">选择一位家人</option>
                  {people.map((p) => <option key={p.id} value={p.id}>{p.displayName}</option>)}
                </select>
              </label>
              {target && kind ? (
                <div className="space-y-2">
                  <p className="break-words">向 {target.displayName} 发送“{kindLabel[kind]}”？</p>
                  <div className="flex flex-wrap gap-2">
                    <Button variant="outline" onClick={() => setKind(undefined)}>取消</Button>
                    <Button onClick={() => void perform(() => postMessageToMember(target.id, kind), '消息已发送，等待对方确认。')}>确认发送</Button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap gap-2">
                  <Button variant="soft" disabled={!target} onClick={() => setKind('arrived')}>我到家了</Button>
                  <Button variant="soft" disabled={!target} onClick={() => setKind('safe')}>我平安</Button>
                </div>
              )}
            </fieldset>}
        <p className="text-xs leading-relaxed text-text-muted">仅在你确认后发送。系统不会根据传感器或位置推断谁已到家，未回复也无法判断是否遇险。</p>
      </section>
      <div aria-live="polite" className="text-xs">
        {notice && <p className="text-status-success">{notice}</p>}
        {failure && <p role="alert" className="text-status-danger">{failure}</p>}
      </div>
      <section className="space-y-2">
        <h3 className="font-semibold">最近消息与安全提醒</h3>
        {!box.events?.length && <p className="text-text-muted">暂无消息。站内提醒需打开网页查看，无法保证离线送达或持续监测。</p>}
        <ul className="divide-y divide-border-default">
          {(box.events ?? []).map((event) => {
            const urgent = event.kind === 'warning' && !event.outgoing && actionsFor(event).length > 0
            return (
              <li key={event.id} className="space-y-2 py-3">
                <div className="flex flex-wrap items-center justify-between gap-1">
                  <span className="break-all text-xs text-text-secondary">
                    {event.outgoing ? '发给 ' + event.to : '来自 ' + (event.from || '家庭系统')} · {new Date(event.createdAt).toLocaleString('zh-CN', { timeZone: zone })}
                  </span>
                  <Badge variant={urgent ? 'danger' : event.status === 'resolved' ? 'success' : 'secondary'}>{statusLabel[event.status]}</Badge>
                </div>
                <p className={urgent ? 'break-words font-semibold text-status-danger' : 'break-words'}>
                  {event.status === 'withdrawn' ? '此消息已撤回' : event.message || kindLabel[event.kind]}
                </p>
                <div className="flex flex-wrap gap-2">
                  {actionsFor(event).map((status) => <Button variant="outline" size="sm" key={status} disabled={busy}
                    onClick={() => void perform(() => setMessageStatus(event.id, status), statusLabel[status])}>
                    {actionLabel[status]}
                  </Button>)}
                </div>
              </li>
            )
          })}
        </ul>
      </section>
    </div>
  )
}
