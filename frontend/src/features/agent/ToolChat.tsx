import { useEffect, useRef, useState } from 'react'
import { Send, ArrowLeft, Bell, NotebookPen } from 'lucide-react'
import { Button } from '../../components/ui/button.tsx'
import type { Actions } from './AgentPanel.tsx'
import type { Workspace } from './AgentProvider.tsx'
import {
  dueCount,
  errorText,
  field,
  itemName,
  minuteText,
  onText,
  type SwitchPreview,
  type JournalChange,
  type AgentItem,
  type Dashboard,
} from './client.ts'
import type { ChatRoute } from '../mascot/ChatModels.tsx'
import { editorContext } from './editorContext.ts'
import InferenceReview from './InferenceReview.tsx'
import { inferInput, type Inquiry, type InferenceInput } from './inference.ts'
import { interpret, type ToolIntent } from './intent.ts'
import AgentMemory from './AgentMemory.tsx'
import AgentReminders from './AgentReminders.tsx'

type Card =
  | { kind: 'switch'; result: SwitchPreview }
  | { kind: 'edit'; change: JournalChange; summary: string }
  | { kind: 'note'; item: AgentItem; note: string }

type View = 'chat' | 'trace' | 'memory' | 'reminders' | 'entries'
type Line = { user?: boolean; text: string }
type Props = { route?: ChatRoute; actions: Actions; workspace: Workspace }

export default function ToolChat({ actions, workspace, route }: Props) {
  const mode = 'dot'
  const { client, data, busy, run, accept } = actions
  const { tools, revision: rev } = data

  const context = useRef<{ session: number; lines: string[] }>({ session: 0, lines: [] })
  const [question, setQuestion] = useState<Inquiry>()
  const [view, setView] = useState<View>('chat')
  const [text, setText] = useState('')
  const [messages, setMessages] = useState<Line[]>([])
  const [pending, setPending] = useState<{ rev: number; card: Card }>()
  const [expired, setExpired] = useState(false)
  const scroll = useRef<HTMLDivElement>(null)
  const request = useRef<AbortController | null>(null)
  const submitted = useRef<string | undefined>(undefined)
  const enabled = tools.enabled && tools.dot
  const due = dueCount(data)
  const card = pending?.rev === rev ? pending.card : undefined
  const ticket = card && 'result' in card && card.result.token ? card.result : undefined
  useEffect(
    () => () => {
      request.current?.abort()
    },
    [],
  )
  useEffect(() => {
    const el = scroll.current
    if (el) el.scrollTop = el.scrollHeight
  }, [messages, pending, view])
  useEffect(() => {
    setExpired(false)
    if (!ticket) return
    const id = window.setTimeout(() => setExpired(true), 60000)
    return () => window.clearTimeout(id)
  }, [ticket])
  useEffect(() => {
    if (!ticket) return
    // Cancellation is token-specific and cannot withdraw a newer preview.
    return () => {
      if (submitted.current !== ticket.token) void client.cancel(rev, ticket.token).catch(() => {})
    }
  }, [ticket, client, rev])
  const line = (s: string, user = false) => setMessages((old) => [...old.slice(-29), { user, text: s }])
  function review(next: Card) {
    setView('chat')

    setPending({ rev, card: next })
  }
  function sync(next: Dashboard, notice: string) {
    accept(next)
    line(notice)
  }
  function confirm() {
    if (!card || busy || expired) return
    run(async () => {
      submitted.current = ticket?.token
      if (card.kind === 'switch') {
        await client.switch(rev, card.result)
        setPending(undefined)
        line(itemName(card.result.item) + ' · 已' + onText(card.result.on))
        accept(await client.dashboard())
      } else if (card.kind === 'note') {
        const next = await client.save(rev, card.item.id, { ...card.item.memo, note: card.note })
        setPending(undefined)
        sync(next, '已更新个人物品备注。')
      } else {
        const next = await client.journal(rev, card.change)
        setPending(undefined)
        sync(
          next,
          card.change.op === 'add'
            ? '已保存 ' + card.summary
            : card.change.op === 'done'
              ? '已完成本次提醒。'
              : '已移除。',
        )
      }
    }, true)
  }
  async function propose(action: ToolIntent, prompt: string, controller: AbortController) {
    switch (action.kind) {
      case 'attach':
        return line('请在智能助手中选择导入。')
      case 'say':
        return line(action.text)
      case 'view':
        return setView(action.view)
      case 'add': {
        const c = action.change
        const summary = (c.minute === null ? '记忆' : (c.date || '每天') + ' ' + minuteText(c.minute)) + ' · ' + c.text
        return review({ kind: 'edit', change: c, summary })
      }
      case 'note':
        return review(action)
      case 'switch': {
        const result = await client.propose(rev, action.item.id, action.on)
        if (controller.signal.aborted) {
          await client.cancel(rev, result.token)
          return
        }
        return review({ kind: 'switch', result })
      }
      case 'inspect': {
        const info = await client.insights(action.item.id)
        const readings = info.readings.map((r) => r.key + ' ' + String(r.value)).join('，')
        return line(
          [
            itemName(action.item),
            '近半小时本人开 / 关指令 ' + info.commandsOn + ' / ' + info.commandsOff + ' 次',
            info.samples ? '观察到 ' + info.starts + ' 次开启、' + info.stops + ' 次关闭' : '没有有效的开关读数',
            readings,
            info.partial || info.commandsPartial ? '仅有部分记录，请到物品记忆核对。' : '',
          ]
            .filter(Boolean)
            .join('\n'),
        )
      }
    }
  }

  const currentCanvas = () =>
    workspace.user.role === 'admin' && tools.trace && workspace.canEdit
      ? editorContext(workspace, tools.inventory)
      : undefined
  function ask(prompt: string) {
    if (!enabled || busy || question || !prompt) return
    setQuestion({
      mode,
      prompt,
      canvas: currentCanvas(),
      history: messages
        .filter((m) => m.user)
        .slice(-4)
        .map((m) => m.text),
    })
  }
  function directMessage(prompt: string) {
    if (!enabled || busy || card || !prompt || !route?.direct || !route.target?.configured) return
    const history = context.current.session === route.session ? context.current.lines : []
    submitTask(
      inferInput(
        { mode, prompt, history, target: route.target, canvas: route.canvas ? currentCanvas() : undefined },
        { inventory: route.devices && tools.inventory, history: true, canvas: route.canvas },
      ),
      route.session,
    )
  }
  function submitTask(input: InferenceInput, session?: number) {
    if ((!question && !session) || busy) return
    const controller = new AbortController()
    request.current?.abort()
    request.current = controller
    run(async () => {
      try {
        const proposal = await client.infer(rev, input, controller.signal)
        if (controller.signal.aborted) return
        setQuestion(undefined)
        setText('')
        line(input.prompt, true)
        const source = input.model + ' · ' + proposal.steps + ' 轮'
        if (session) {
          const prior = context.current.session === session ? context.current.lines : []
          const pair = ['用户 ' + input.prompt.slice(0, 495)]
          if (proposal.tool === 'reply') pair.push('助手 ' + proposal.text.slice(0, 495))
          context.current = { session, lines: [...prior, ...pair].slice(-4) }
        }
        if (proposal.tool === 'reply') {
          line(source + '\n' + proposal.text)
          return
        }
        if (proposal.tool === 'layout' || proposal.tool === 'move') return line('请在智能助手中编辑户型。')
        line(source + ' · 以下内容仍需你核对。')
        if (proposal.tool === 'remember' || proposal.tool === 'remind') {
          const change: JournalChange =
            proposal.tool === 'remember'
              ? { op: 'add', text: proposal.text, minute: null }
              : { op: 'add', text: proposal.text, minute: proposal.minute, date: proposal.date }
          return await propose({ kind: 'add', change }, input.prompt, controller)
        }
        const item = data.items.find((i) => i.id === proposal.itemId)
        if (!item) return line('目标已变化，请重新加载物品。')
        const action: ToolIntent =
          proposal.tool === 'note'
            ? { kind: 'note', item, note: proposal.text }
            : proposal.tool === 'switch'
              ? { kind: 'switch', item, on: proposal.on }
              : { kind: 'inspect', item }
        await propose(action, input.prompt, controller)
      } catch (e) {
        if (controller.signal.aborted) return
        setQuestion(undefined)
        line(errorText(e))
      }
    })
  }
  function send(value: string) {
    const prompt = value.trim()
    if (!prompt || busy || card || !enabled) return
    line(prompt, true)
    setText('')
    const controller = new AbortController()
    request.current?.abort()
    request.current = controller
    run(async () => {
      try {
        const current = prompt.includes('提醒') ? await client.dashboard() : data
        if (controller.signal.aborted) return
        if (current !== data) accept(current)
        if (current.revision !== rev) return line('授权或记录已更新，请核对后再发送。')
        const action = interpret(mode, prompt, current)
        await propose(action, prompt, controller)
      } catch (e) {
        if (!controller.signal.aborted) line(errorText(e))
      }
    })
  }
  const jump = (v: View) => {
    if (!busy && !card) setView(v)
  }
  const outbound = question && (
    <InferenceReview
      key={route?.target?.provider + '/' + route?.target?.model}
      target={route?.target}
      question={question}
      data={data}
      busy={busy}
      onCancel={() => setQuestion(undefined)}
      onSubmit={submitTask}
    />
  )
  if (outbound) return outbound
  if (!enabled) return <p className="p-4 text-sm">请点击「工具权限」开启 Dot 和需要的个人工具。</p>
  if (view !== 'chat')
    return (
      <>
        <div className="flex shrink-0 items-center gap-1 p-2">
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setView('chat')}>
            <ArrowLeft className="size-4" />
            返回对话
          </Button>
          <strong className="text-xs">
            {{ memory: '物品记忆', trace: '精细描图', entries: '私人记忆', reminders: '今日提醒' }[view]}
          </strong>
          <span className="ml-auto text-xs text-text-muted">{data.now.slice(11, 16)} · 住宅时间</span>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-4 text-sm">
          {view === 'memory' && tools.inventory && <AgentMemory {...actions} />}
          {view === 'reminders' && tools.reminders && <AgentReminders {...actions} />}
          {view === 'entries' && tools.memory && (
            <div className="space-y-2">
              {!data.entries?.length && <p className="p-3">暂无记录。试试“记住 备用钥匙在玄关”。</p>}
              {data.entries?.map((e) => (
                <article key={e.id} className="rounded-lg border border-border-default p-3 text-xs">
                  <div className="text-text-secondary">
                    {e.minute === null ? '私人记忆' : (e.date || '每天') + ' ' + minuteText(e.minute)}
                    {e.due ? ' · 到期' : ''}
                  </div>
                  <p className="my-1 break-words text-sm">{e.text}</p>
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() =>
                      review({ kind: 'edit', change: { op: 'remove', id: e.id }, summary: '删除 · ' + e.text })
                    }
                  >
                    删除
                  </Button>
                </article>
              ))}
            </div>
          )}
        </div>
      </>
    )
  const options: [View, string][] = []
  if (tools.reminders) options.push(['reminders', '今日提醒' + (due ? ' ' + due : '')])
  if (tools.memory) options.push(['entries', '私人记忆'])
  if (tools.inventory) options.push(['memory', '物品记忆'])
  return (
    <>
      <div className="flex shrink-0 flex-wrap gap-1 px-3 pt-2">
        {options.map(([key, title]) => (
          <Button size="xs" variant="ghost" disabled={!!card || busy} key={key} onClick={() => jump(key)}>
            {title}
          </Button>
        ))}
      </div>
      <div
        ref={scroll}
        className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-3 py-3 text-sm"
        aria-live="polite"
      >
        {!!due && (
          <button
            type="button"
            disabled={!!card || busy}
            className="flex w-full items-center gap-2 rounded-lg bg-accent-soft p-2 text-left text-xs font-medium text-accent"
            onClick={() => jump('reminders')}
          >
            <Bell size={16} />
            <span className="min-w-0 truncate">
              {due} 条提醒已到时间 · {data.entries?.find((e) => e.due)?.text ?? '点击查看'}
            </span>
          </button>
        )}
        {!messages.length && (
          <div className="space-y-2 rounded-xl border border-border-default bg-bg-app p-3">
            <h3 className="flex items-center gap-2 font-semibold">
              <NotebookPen size={16} />
              今天需要我记住什么？
            </h3>
            <p className="text-xs leading-relaxed text-text-secondary">
              按住宅时区 {data.zone} 提醒，页面在前台时通知。提醒不会自动控制设备。
            </p>
            {['每天 21:30 提醒我关灯', '记住 备用钥匙在玄关', '查看习惯建议'].map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => setText(s)}
                className="block rounded-md border border-border-default bg-bg-surface px-2 py-1 text-left text-xs hover:text-accent"
              >
                {s}
              </button>
            ))}
          </div>
        )}
        {messages.map((m, n) => (
          <div
            key={n}
            className={
              'w-fit max-w-[95%] whitespace-pre-wrap break-words rounded-xl px-3 py-2 text-[13px] leading-relaxed ' +
              (m.user ? 'ml-auto bg-accent-soft text-text-primary' : 'border border-border-default bg-bg-app')
            }
          >
            {m.text}
          </div>
        ))}
        {card && (
          <div className="space-y-2 rounded-xl border border-accent-border bg-bg-app p-3">
            {card.kind === 'switch' ? (
              <>
                <p>{itemName(card.result.item)}</p>
                <strong className="text-accent">
                  {onText(card.result.item.on)} → {onText(card.result.on)}
                </strong>
                <p className="text-xs">
                  {card.result.physical ? '将操作真实米家台灯，请确认现场情况。' : '仅操作这台模拟设备。'}本次确认 60
                  秒内有效。
                </p>
              </>
            ) : card.kind === 'note' ? (
              <p>
                {itemName(card.item)} · 将个人备注更新为“{card.note}”
              </p>
            ) : (
              <p className="break-words">{card.summary}</p>
            )}
            {expired && <p className="text-xs">预览已过期，请取消后重新发送。</p>}
            <div className="flex gap-2">
              <Button
                size="sm"
                disabled={busy}
                onClick={() => {
                  setPending(undefined)
                  line('已取消，未执行。')
                }}
              >
                取消
              </Button>
              <Button size="sm" variant="default" disabled={busy || expired} onClick={confirm}>
                {card.kind === 'switch'
                  ? card.result.physical
                    ? '确认操作真机'
                    : '确认执行'
                  : card.kind === 'edit' && card.change.op === 'remove'
                    ? '确认删除'
                    : '确认保存'}
              </Button>
            </div>
          </div>
        )}
      </div>
      <form
        className="shrink-0 space-y-2 border-t border-border-default p-2"
        onSubmit={(e) => {
          e.preventDefault()
          if (route?.direct) directMessage(text.trim())
          else send(text)
        }}
      >
        {!card && (
          <div className="flex items-center justify-between gap-1 text-xs text-text-secondary">
            <span>{route?.direct ? '全程 AI' : '本地处理'}</span>
            <Button type="button" size="xs" disabled={busy || !text.trim()} onClick={() => ask(text.trim())}>
              {route?.direct ? '附加内容预览' : '模型外发预览'}
            </Button>
          </div>
        )}
        <div className="flex gap-1.5">
          <input
            value={text}
            onChange={(e) => setText(e.target.value)}
            aria-label="Dot 指令"
            maxLength={500}
            disabled={busy || !!card}
            placeholder={route?.direct ? '向 ' + route.target?.model + ' 提问或分配任务' : '提醒、记住或控制设备'}
            className={field + ' flex-1'}
          />
          <Button
            type="submit"
            variant="default"
            size="icon"
            disabled={busy || !!card || !text.trim()}
            aria-label="发送指令"
          >
            <Send size={15} />
          </Button>
        </div>
      </form>
    </>
  )
}
