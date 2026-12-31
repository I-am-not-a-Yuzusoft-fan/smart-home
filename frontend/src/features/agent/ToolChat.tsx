import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { Paperclip, Send, X, ArrowLeft, Bell, ScanLine, NotebookPen } from 'lucide-react'
import { ApiError } from '../../api/client.ts'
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
import MoveReview from './MoveReview.tsx'
import { moveCommand, moveDraft, isMovement, draftChanges } from './movement.ts'
import type { MovePreview, MoveRequest, FurnitureMove, PlanPreview } from './client.ts'
import InferenceReview from './InferenceReview.tsx'
import { inferInput, thumbnail, type Inquiry, type InferenceInput } from './inference.ts'
import { drawingRequest, exampleRoom, roomCommand } from './roomCommand.ts'
import { readBundle } from './importDraft.ts'
import { interpret, type ToolIntent } from './intent.ts'
import { prepareFiles, type ReviewData } from './ImportReview.tsx'
import ImportReview from './ImportReview.tsx'
import AgentMemory from './AgentMemory.tsx'
import AgentReminders from './AgentReminders.tsx'

const Trace = lazy(() => import('./AgentTrace.tsx'))

type DrawingCard = { kind: 'plan'; generatedBy?: number } & ReviewData
type Card =
  | DrawingCard
  | { kind: 'move'; result: MovePreview; version: number; request: MoveRequest }
  | { kind: 'adjust'; before: DrawingCard; after: DrawingCard; result: PlanPreview; moves: FurnitureMove[] }
  | { kind: 'switch'; result: SwitchPreview }
  | { kind: 'edit'; change: JournalChange; summary: string }
  | { kind: 'note'; item: AgentItem; note: string }

type View = 'chat' | 'trace' | 'memory' | 'reminders' | 'entries'
type Line = { user?: boolean; text: string }
type Props = { route?: ChatRoute; mode: 'agent' | 'dot'; actions: Actions; workspace: Workspace }

export default function ToolChat({ mode, actions, workspace, route }: Props) {
  const { client, data, busy, run, accept } = actions
  const { tools, revision: rev } = data
  const dot = mode === 'dot'
  const context = useRef<{ session: number; lines: string[] }>({ session: 0, lines: [] })
  const [question, setQuestion] = useState<Inquiry>()
  const [response, setResponse] = useState('')
  const [draw, setDraw] = useState(false)
  const [view, setView] = useState<View>('chat')
  const [text, setText] = useState('')
  const [files, setFiles] = useState<File[]>([])
  const [messages, setMessages] = useState<Line[]>([])
  const [pending, setPending] = useState<{ rev: number; card: Card }>()
  const [expired, setExpired] = useState(false)
  const scroll = useRef<HTMLDivElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const request = useRef<AbortController | null>(null)
  const submitted = useRef<string | undefined>(undefined)
  const enabled = tools.enabled && (!dot || tools.dot)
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
    setResponse('')
    setPending({ rev, card: next })
  }
  function reviewDrawing(next: DrawingCard) {
    if (card?.kind === 'plan') {
      const moves = draftChanges(card.result, next.result)
      if (moves.length) {
        review({ kind: 'adjust', moves, before: card, after: next, result: next.result })
        return
      }
    }
    review(next)
  }
  async function previewMove(request: MoveRequest, controller: AbortController) {
    const version = workspace.version
    const result = await client.previewMove(rev, version, request)
    if (controller.signal.aborted) {
      await client.cancel(rev, result.token)
      return
    }
    review({ kind: 'move', result, version, request })
  }
  function sync(next: Dashboard, notice: string) {
    accept(next)
    line(notice)
  }
  function confirm() {
    if (!card || busy || expired || (card.kind === 'plan' && card.draft.previewOnly)) return
    if (card.kind === 'adjust') {
      review(card.after)
      return
    }
    run(async () => {
      submitted.current = ticket?.token
      if (card.kind === 'move') {
        try {
          await client.applyMove(rev, card.version, card.request, card.result.token)
        } catch (e) {
          await workspace.onApplied(true, true)
          throw e
        }
        setPending(undefined)
        await workspace.onApplied(false, true)
        sync(await client.dashboard(), '已按预览移动 ' + card.result.moves.map((m) => m.name).join('、') + '。')
      } else if (card.kind === 'plan') {
        try {
          await client.applyPlan(rev, card.draft, card.result.token)
        } catch (e) {
          if (!(e instanceof ApiError) || e.status >= 500) await workspace.onApplied(true)
          throw e
        }
        setPending(undefined)
        setFiles([])
        await workspace.onApplied()
        sync(
          await client.dashboard(),
          '已导入 ' + (card.result.layout.objects?.length ?? 0) + ' 件物品。可在户型编辑里核对或撤销。',
        )
      } else if (card.kind === 'switch') {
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
        setText(prompt)
        line('请选择 PNG、JPEG 或 JSON。可同时选一张图和一份家具清单，选好后将自动生成半透明预览。')
        fileInput.current?.click()
        return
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

  // Preparing a review never touches the provider. Keep the previous preview
  // visible until its replacement has passed the same server layout checks.
  function ask(prompt: string) {
    if (!enabled || busy || question) return
    const image = !dot ? files.find((f) => f.type === 'image/png' || f.type === 'image/jpeg') : undefined
    const prior = card?.kind === 'plan' ? card.draft : undefined
    if (!route?.direct && card?.kind === 'plan' && isMovement(prompt)) {
      run(async () => {
        try {
          const draft = moveDraft(prompt, card.draft, card.result)
          const result = await client.previewPlan(rev, draft)
          if (!draftChanges(card.result, result).length) {
            review({ ...card, result })
            setResponse('目标位置没有变化，请调整距离。')
            return
          }
          reviewDrawing({ ...card, draft, result, summary: '已按描述调整草稿，请核对位置。' })
        } catch (e) {
          setResponse(errorText(e))
        }
      })
      return
    }
    if (
      route?.direct &&
      route.target?.configured &&
      card?.kind === 'plan' &&
      card.generatedBy === route.session &&
      !files.length
    ) {
      submitTask(inferInput({ mode, prompt, draft: card.draft, history: [], target: route.target }, {}), route.session)
      return
    }
    if (!prompt && !image && !prior) return
    if (!prior && files.length && !image) return line('请先检查 JSON 并生成本地预览，再从成图预览请模型调整。')
    const shouldDraw = !dot && !prior && (draw || !!image || drawingRequest(prompt))
    if (shouldDraw && (!tools.trace || workspace.user.role !== 'admin' || (!!image && !workspace.canDraw)))
      return line('请由有识图权限的管理员在空家庭中绘制。')
    run(async () => {
      let draft = prior
      if (shouldDraw) {
        const json = files.find((f) => /\.json$/i.test(f.name))
        if (files.length > 1 && (!json || json === image || json.size > 524288 || !tools.import))
          return line('请检查附件类型、大小和物品导入权限。')
        const source = json ? readBundle(await json.text()) : undefined
        draft = {
          version: workspace.version,
          automatic: true,
          previewOnly: !workspace.canDraw,
          walls: source?.walls ?? [],
          items: source?.items,
          rooms: source?.rooms,
        }
      }
      const inquiry: Inquiry = {
        mode,
        prompt: prompt || '请按图纸绘制户型，核对门窗与比例。',
        draft,
        history: messages
          .filter((m) => m.user)
          .slice(-4)
          .map((m) => m.text),
        image: image ? await thumbnail(image) : undefined,
      }
      setResponse('')
      setQuestion(inquiry)
    })
  }
  function directMessage(prompt: string) {
    if (!enabled || busy || card || !prompt || !route?.direct || !route.target?.configured) return
    const history = context.current.session === route.session ? context.current.lines : []
    const canCreate = !dot && tools.trace && workspace.user.role === 'admin'
    const draft = canCreate
      ? { automatic: true, version: workspace.version, walls: [], previewOnly: !workspace.canDraw }
      : undefined
    submitTask(
      inferInput(
        { mode, prompt, history, target: route.target, draft },
        { inventory: route.devices && tools.inventory, history: true },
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
        setDraw(false)
        line(input.prompt, true)
        const source = input.model + ' · ' + proposal.steps + ' 轮'
        if (session) {
          const prior = context.current.session === session ? context.current.lines : []
          const pair = ['用户 ' + input.prompt.slice(0, 495)]
          if (proposal.tool === 'reply') pair.push('助手 ' + proposal.text.slice(0, 495))
          context.current = { session, lines: [...prior, ...pair].slice(-4) }
        }
        if (proposal.tool === 'reply') {
          if (card?.kind === 'plan') setResponse(source + ' · ' + proposal.text)
          else line(source + '\n' + proposal.text)
          return
        }
        if (proposal.tool === 'layout') {
          const draft = proposal.draft
          const result = await client.previewPlan(rev, draft)
          if (controller.signal.aborted) {
            if (result.token) await client.cancel(rev, result.token)
            return
          }
          reviewDrawing({
            kind: 'plan',
            generatedBy: session,
            draft,
            result,
            scale: '模型方案，尺寸请核对',
            editable: false,
            overlay: false,
            resultWidth: undefined,
            summary: source + ' · ' + (proposal.text || '已通过布局校验，请查看成图。'),
          })
          return
        }
        if (proposal.tool === 'move') {
          await previewMove(proposal.move, controller)
          return
        }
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
        if (card?.kind === 'plan') setResponse(errorText(e))
        else line(errorText(e))
      }
    })
  }
  function send(value: string, attachments = files, retry = false) {
    if (!enabled || busy || (card && !retry)) return
    if (retry) setPending(undefined)
    const prompt = value.trim() || (!dot && attachments.length ? '识别并预览附件' : '')
    if (!prompt) return
    line(prompt, true)
    setText('')
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    run(async () => {
      try {
        if (attachments.length && !dot) {
          if (!tools.trace || workspace.user.role !== 'admin') return line('仅授权识图的管理员可以导入。')
          if (attachments.some((f) => /\.json$/i.test(f.name)) && !tools.import)
            return line('请先在聊天的「工具权限」中授权「导入房间与物品」。')
          const task = await prepareFiles(attachments, prompt, workspace.version, controller.signal)
          const { draft } = task
          if (controller.signal.aborted) return
          if (!draft.append && !workspace.canDraw)
            return line('已识别 ' + draft.walls.length + ' 条墙线。已有户型不会被替换。可单独选择物品 JSON 进行追加。')
          if (draft.items?.length && !tools.import) return line('请先在聊天的「工具权限」中授权「导入房间与物品」。')
          let result = await client.previewPlan(rev, draft)
          if (
            !controller.signal.aborted &&
            tools.import &&
            !draft.items?.length &&
            /智能布置|推荐家具/.test(prompt) &&
            result.suggestedItems?.length
          ) {
            draft.items = result.suggestedItems.map(({ name, typeKey, roomHash, roomName, x, y, rotation }) => ({
              name,
              typeKey,
              roomHash,
              roomName,
              x,
              y,
              rotation,
            }))
            draft.rooms = result.layout.names ?? undefined
            task.summary += ' 预览含系统推荐的家具与模拟设备。'
            result = await client.previewPlan(rev, draft)
          }
          if (controller.signal.aborted) {
            await client.cancel(rev, result.token)
            return
          }
          review({ kind: 'plan', ...task, result })
          return
        }
        if (!dot && !drawingRequest(prompt) && isMovement(prompt)) {
          if (!tools.trace || !tools.import || !tools.inventory || workspace.user.role !== 'admin')
            return line('请由管理员在「工具权限」开启读取物品、识图建户和导入房间与物品。')
          await previewMove(moveCommand(prompt, data.items), controller)
          return
        }
        if (!dot && drawingRequest(prompt)) {
          if (!tools.trace || !tools.import || workspace.user.role !== 'admin')
            return line('请由管理员在「工具权限」开启识图建户和导入房间与物品。')
          const room = roomCommand(prompt)
          if (!room) return line('单房间请给出长宽或面积，例如“' + exampleRoom + '”。更复杂的要求可开启全程 AI。')
          const result = await client.previewPlan(rev, {
            automatic: true,
            version: workspace.version,
            walls: [],
            room,
            previewOnly: !workspace.canDraw,
          })
          if (controller.signal.aborted) {
            if (result.token) await client.cancel(rev, result.token)
            return
          }
          if (!result.draft) return line('未收到房间草稿，请刷新后重试。')
          review({
            kind: 'plan',
            draft: result.draft,
            result,
            scale: room.areaM2 ? '按面积估算长宽' : '按指定长宽绘制',
            editable: false,
            overlay: false,
            resultWidth: undefined,
            summary: '本地绘制 · ' + room.name + '。请核对尺寸和物品位置。',
          })
          return
        }
        const current = dot && prompt.includes('提醒') ? await client.dashboard() : data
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
  if (card?.kind === 'adjust' || card?.kind === 'move')
    return (
      <MoveReview
        workspace={workspace}
        moves={card.kind === 'move' ? card.result.moves : card.moves}
        draft={card.kind === 'adjust' ? card.before : undefined}
        busy={busy}
        expired={expired}
        onConfirm={confirm}
        onCancel={() => {
          if (card.kind === 'move') {
            setPending(undefined)
            line('已取消移动，原位置保持不变。')
            return
          }
          run(async () => {
            const result = await client.previewPlan(rev, card.before.draft)
            review({ ...card.before, result })
            setResponse('已取消本次移动，保留上一个草稿。')
          })
        }}
      />
    )
  if (card?.kind === 'plan')
    return (
      <ImportReview
        {...card}
        key={card.result.token}
        localAdjust={!route?.direct}
        directAdjust={route?.direct && card.generatedBy === route.session && !files.length}
        onAsk={ask}
        response={response}
        outbound={outbound}
        workspace={workspace}
        busy={busy}
        expired={expired}
        onAddItems={
          files.length === 1 && card.overlay && tools.import
            ? (file) => {
                const both = [...files, file]
                setFiles(both)
                send(card.scale === '指定总宽' ? '总宽 ' + card.resultWidth + ' 厘米' : '对齐家具与图纸', both, true)
              }
            : undefined
        }
        onCancel={() => {
          setPending(undefined)
          setFiles([])
          line('已取消，未导入。')
        }}
        onConfirm={confirm}
        onRetry={(width) => {
          if (width && card.editable) return send('总宽 ' + width + ' 厘米', files, true)
          // Refresh the approval ticket for this exact draft. Never revert a model edit
          // to the original files or repeat a paid inference on expiry.
          run(async () => {
            const result = await client.previewPlan(rev, card.draft)
            review({ ...card, result })
          })
        }}
      />
    )
  if (outbound) return outbound
  if (!enabled)
    return (
      <div className="m-3 rounded-xl border border-border-default bg-bg-app p-4 text-sm leading-relaxed">
        <p className="font-semibold">{dot ? 'Dot 尚未启用' : 'Agent 尚未启用'}</p>
        <p className="mt-2 text-text-secondary">
          请点击聊天上方的「工具权限」，开启
          {dot ? '个人工具和 Dot，按需授权记忆、提醒或控制' : '个人工具，按需授权识图与物品读取'}
          。保存后回到这里发送指令。
        </p>
      </div>
    )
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
          {view === 'trace' && tools.trace && (
            <Suspense fallback="载入中…">
              <Trace
                {...actions}
                {...workspace}
                onApplied={async () => {
                  await workspace.onApplied()
                  setView('chat')
                  line('户型已绘制。现在可以附加物品 JSON。')
                }}
              />
            </Suspense>
          )}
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
  if (!dot && tools.trace) options.push(['trace', '精细描图'])
  if (dot && tools.reminders) options.push(['reminders', '今日提醒' + (due ? ' ' + due : '')])
  if (dot && tools.memory) options.push(['entries', '私人记忆'])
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
        {dot && !!due && (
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
              {dot ? <NotebookPen size={16} /> : <ScanLine size={16} />}
              {dot ? '今天需要我记住什么？' : '描述新房间，或导入图纸和家具'}
            </h3>
            <p className="text-xs leading-relaxed text-text-secondary">
              {dot
                ? '按住宅时区 ' + data.zone + ' 提醒，页面在前台时通知。内容仅自己可见。提醒不会自动控制设备。'
                : '说出房间尺寸和家具摆法，或选择图纸和 JSON。已有家具可按名称移动，先在画布查看位置，再确认。'}
            </p>
            {!dot && tools.trace && (
              <Button size="sm" variant="default" disabled={busy} onClick={() => fileInput.current?.click()}>
                一键导入户型与家具
              </Button>
            )}
            {(dot
              ? ['每天 21:30 提醒我关灯', '记住 备用钥匙在玄关', '查看习惯建议']
              : [exampleRoom, '把茶几向右移动 30 厘米', '沙发在哪里']
            ).map((s) => (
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
          if (route?.direct && !files.length) directMessage(text.trim())
          else if (draw && !files.length) ask(text.trim())
          else send(text)
        }}
      >
        {!card && (
          <div className="flex items-center justify-between gap-1 text-xs text-text-secondary">
            {!dot && !route?.direct && tools.trace && !files.length ? (
              <label className="flex items-center gap-1">
                <input type="checkbox" disabled={busy} checked={draw} onChange={(e) => setDraw(e.target.checked)} />
                按描述绘图
              </label>
            ) : (
              <span>{route?.direct ? '全程 AI · 不降级' : '默认本地处理'}</span>
            )}
            <Button
              type="button"
              size="xs"
              disabled={busy || (!text.trim() && !files.length)}
              onClick={() => ask(text.trim())}
            >
              {route?.direct ? '附加内容预览' : '模型外发预览'}
            </Button>
          </div>
        )}
        {!dot &&
          files.map((f) => (
            <button
              key={f.name}
              type="button"
              className="flex max-w-full items-center gap-1 rounded bg-bg-subtle px-2 py-1 text-xs"
              disabled={busy || !!card}
              onClick={() => setFiles((old) => old.filter((i) => i !== f))}
            >
              <span className="truncate">{f.name}</span>
              <X size={13} />
            </button>
          ))}
        <div className="flex gap-1.5">
          {!dot && tools.trace && (
            <>
              <input
                ref={fileInput}
                type="file"
                multiple
                hidden
                aria-label="添加图纸或 JSON"
                accept="image/png,image/jpeg,.json"
                onChange={(e) => {
                  const incoming = Array.from(e.target.files ?? [])
                  e.target.value = ''
                  const merged = [...files, ...incoming]
                  if (merged.length > 2) return line('每次只支持一张图片和一份 JSON，请先移除多余附件。')
                  if (!incoming.length) return
                  setFiles(merged)
                  send(text, merged)
                }}
              />
              <Button
                type="button"
                size="icon"
                variant="ghost"
                aria-label="添加附件"
                disabled={busy || !!card}
                onClick={() => fileInput.current?.click()}
              >
                <Paperclip size={16} />
              </Button>
            </>
          )}
          <input
            value={text}
            onChange={(e) => setText(e.target.value)}
            aria-label={dot ? 'Dot 指令' : 'Agent 指令'}
            maxLength={500}
            disabled={busy || !!card}
            placeholder={
              route?.direct
                ? '向 ' + route.target?.model + ' 提问或分配任务'
                : dot
                  ? '提醒、记住或控制设备'
                  : '描述任务或直接选文件'
            }
            className={field + ' flex-1'}
          />
          <Button
            type="submit"
            variant="default"
            size="icon"
            disabled={busy || !!card || (!text.trim() && !files.length)}
            aria-label="发送指令"
          >
            <Send size={15} />
          </Button>
        </div>
      </form>
    </>
  )
}
