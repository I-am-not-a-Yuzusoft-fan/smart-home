import { useState } from 'react'
import { Button } from '../../components/ui/button.tsx'
import type { Actions } from './AgentPanel.tsx'
import { itemName, itemPosition, minuteText, onText, timeText, type LightPreview } from './client.ts'

export default function AgentReminders({ data, client, busy, change, run, accept }: Actions) {
  const [preview, show] = useState<LightPreview>()
  const reminders = data.items.filter(i => i.memo.minute !== null).sort((a, b) =>
    Number(b.due) - Number(a.due) || Number(a.done) - Number(b.done) || Number(a.memo.minute) - Number(b.memo.minute))
  if (preview) {
    const { item, token } = preview
    return <div className="space-y-3 rounded-lg border border-accent-border p-4">
      <h3 className="font-semibold">是否执行这次模拟灯光操作？</h3>
      <p>{itemName(item)} · {item.typeName}</p>
      <p className="text-xs text-text-secondary">{itemPosition(item)}</p>
      <p className="text-lg font-semibold text-accent">{onText(item.on)} → {onText(item.memo.target)}</p>
      <p>仅更改这 1 盏模拟灯。此房间其他成员也会看到变化，设备状态或授权变化后需重新确认。</p>
      <p className="text-xs text-text-muted">状态记录于 {timeText(item.updated!, data.zone)}。本次预览 60 秒内有效。</p>
      <div className="flex gap-2">
        <Button variant="default" disabled={busy} onClick={() => {
          show(undefined)
          // Never retry an actuation after an ambiguous response. Completing
          // today's reminder is a separate action controlled by the user.
          void run(async () => {
            await client.confirm(data.revision, item.id, token)
            accept(await client.dashboard(), false, '模拟灯光操作已完成，请核对后标记今天完成。')
          }, true)
        }}>确认{onText(item.memo.target)}这盏灯</Button>
        <Button disabled={busy} onClick={() => run(async () => {
          show(undefined)
          await client.cancel(data.revision, token)
        })}>取消</Button>
      </div>
    </div>
  }
  return <div className="space-y-3">
    <p className="text-xs leading-relaxed text-text-muted">
      按住宅时区提醒，页面在前台时通知。设备提醒保留一小时，Dot 单次提醒保留到完成。标记完成不会控制设备。
    </p>
    {data.entries?.filter(e=>e.minute!==null).map(e=><div key={e.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-border-default p-3">
      <strong className="text-accent">{e.date || '每天'} {minuteText(e.minute)}</strong>
      <span className="min-w-0 flex-1 break-words">{e.text}</span>
      {e.due ? <Button size="sm" disabled={busy} onClick={()=>change(()=>client.journal(data.revision,{op:'done',id:e.id}),'已完成')}>完成</Button> :
        <span>{e.completed && (e.date || e.completed===data.now.slice(0,10))?'已完成':'已安排'}</span>}
    </div>)}
    {!reminders.length && !data.entries?.some(e=>e.minute!==null) && <p className="rounded-lg bg-bg-app p-4">暂无提醒。请到「物品记忆」中选择物品，或在 Dot 对话里添加提醒。</p>}
    {reminders.map(i => <article key={i.id} className="space-y-2 rounded-lg border border-border-default p-3">
      <div className="flex items-center gap-2">
        <strong className="text-accent">{minuteText(i.memo.minute)}</strong>
        <span className="min-w-0 flex-1 break-words font-medium">{itemName(i)}</span>
        <span className="text-xs text-text-muted">{i.done ? '今天已完成' : i.due ? '现在提醒' : '已安排'}</span>
      </div>
      {i.memo.note && <p className="break-words text-text-secondary">{i.memo.note}</p>}
      {i.lamp && i.memo.target !== null && <p className="text-xs text-text-secondary">{itemPosition(i)}</p>}
      {i.memo.target !== null && <p className="text-xs">
        {!i.lamp ? '设备已变更，操作建议暂停。' : i.on === null ? '当前状态未知，不能执行。' :
          i.on === i.memo.target ? '已处于建议状态，无需操作。' : '建议' + onText(i.memo.target) + '这盏模拟灯。'}
      </p>}
      {i.due && <div className="flex flex-wrap gap-2">
        {i.lamp && i.memo.target !== null && i.on !== null && i.memo.target !== i.on &&
          <Button variant="default" size="sm" disabled={busy} onClick={() => run(async () =>
            show(await client.preview(data.revision, i.id)))}>预览影响</Button>}
        <Button size="sm" disabled={busy} onClick={() => change(() =>
          client.respond(data.revision, i.id, 'done'), '今天已完成，明天照常提醒。')}>今天完成</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => change(() =>
          client.respond(data.revision, i.id, 'snooze'), '已延后 10 分钟。')}>稍后 10 分钟</Button>
      </div>}
    </article>)}
  </div>
}
