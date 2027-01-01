import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Send, ArrowLeft, Bell, NotebookPen } from 'lucide-react'
import { Button } from '../../components/ui/button.tsx'
import type { Actions } from './AgentPanel.tsx'
import type { Workspace } from './AgentProvider.tsx'
import {
  isHomeCheck,
  dueCount,
  errorText,
  field,
  itemName,
  minuteText,
  onText,
  settingFields,
  describeSetting,
  checkedReceipt,
  type SwitchPreview,
  type JournalChange,
  type AgentItem,
  type Dashboard,
} from './client.ts'
import type { ChatRoute, DotLine } from '../mascot/ChatModels.tsx'
import { useTranscriptWindow } from '../mascot/useTranscriptWindow.tsx'
import { editorContext } from './editorContext.ts'
import InferenceReview from './InferenceReview.tsx'
import { inferInput, type Inquiry, type InferenceInput } from './inference.ts'
import { interpret, type ToolIntent } from './intent.ts'
import SkillPicker from './SkillPicker'
import DecisionActions from './DecisionActions'
import { withdrawnRequest, withdrawalNotice } from './spokenTurn'
import { currentRoutine, factRequest, readOnlyTurn, taskContextNeeded, signature } from './dotFacts'
import {
  sameDraftTargets,
  reviewDay,
  continueSchedule,
  editReminder,
  publicationProof,
  type ScheduleContext,
} from './routineContext'
import { timedReview as reviewTimedReply, dialogueTurn, personalRequest, previewQuestions } from './dotDialogue'
import { followHistory, useRoutineFollow } from './useRoutineFollow'
import { useRoutineRefresh } from './useRoutineRefresh'
import { recoveryFor } from './routineOutcome'
import { answerMemory, memoryRequest } from './householdFacts'
import { routineEdit, checkRevision, revisionNote, awaitingRevision, resumeRevision } from './routineThread'
import { RoutineList, RoutineSummary } from './RoutinePanel'
import type { Routine, RoutineDraft, RoutinePreview } from './client'
import {
  localRoutine,
  inferredRoutineDate,
  openScheduleList,
  routineRestatement,
  refineRoutine,
  reviewFragment,
  namedReference,
  proposalTitle,
  repeatLabel,
  timedReference,
  describeRoutine,
  draftOf,
  reminderOnly,
  wantsRoutine,
  immediateControlText,
  resolveRoutineManagement,
} from './routines'
import AgentMemory, { readText } from './AgentMemory.tsx'
import AgentReminders from './AgentReminders.tsx'

type Card =
  | { kind: 'manage'; op: 'pause' | 'remove'; routine: Routine }
  | { kind: 'routine'; draft: RoutineDraft; result: RoutinePreview; id?: string; implicitDate?: boolean }
  | { kind: 'switch'; result: SwitchPreview; recovery?: ReturnType<typeof recoveryFor> }
  | { kind: 'edit'; change: JournalChange; summary: string }
  | { kind: 'note'; item: AgentItem; note: string }

type View = 'routines' | 'chat' | 'trace' | 'memory' | 'reminders' | 'entries'
type Props = { route?: ChatRoute; actions: Actions; workspace: Workspace; onClose: () => void }

export default function ToolChat({ actions, workspace, route, onClose }: Props) {
  const mode = 'dot'
  const { client, data, busy, run, accept } = actions
  const { tools, revision: rev } = data

  const [question, setQuestion] = useState<Inquiry>()
  const [view, setView] = useState<View>('chat')
  const [text, setText] = useState('')
  const [localMessages, setMessages] = useState<DotLine[]>([])
  const messages = route?.dot?.messages ?? localMessages
  const [pending, setPending] = useState<{ rev: number; card: Card }>()
  const [expired, setExpired] = useState(false)
  const scroll = useRef<HTMLDivElement>(null)
  const transcript = useTranscriptWindow(messages, rev, scroll, route?.session ?? 0)
  const decision = useRef<HTMLDivElement>(null)
  const request = useRef<AbortController | null>(null)
  const [planning, setPlanning] = useState<AbortController>()
  const submitted = useRef<string | undefined>(undefined)
  const schedule = useRef<ScheduleContext | undefined>(undefined)
  const enabled = tools.enabled && tools.dot
  const due = dueCount(data) - (data.notices?.length ?? 0)
  const canPlan = tools.inventory && workspace.user.role === 'admin'
  const [dismissed, setDismissed] = useState<string[]>([])
  const [skipped, setSkipped] = useState<string[]>([])
  useLayoutEffect(() => {
    schedule.current = undefined
    setPending(undefined)
    setQuestion(undefined)
    request.current?.abort()
  }, [
    route?.session,
    route?.direct,
    route?.target?.provider,
    route?.target?.model,
    route?.target?.personal,
    workspace.user.id,
    workspace.user.householdId,
    workspace.user.accessRevision,
    workspace.user.role,
    data.zone,
    rev,
  ])
  const card = pending?.rev === rev ? pending.card : undefined
  const ticket = card && 'result' in card && card.result.token ? card.result : undefined
  const timedReview = ticket?.token ?? (card?.kind === 'manage' ? card.routine.id + card.op : undefined)
  useEffect(
    () => () => {
      request.current?.abort()
    },
    [],
  )
  useLayoutEffect(() => {
    const el = scroll.current
    if (!el) return
    if (decision.current) {
      const top = decision.current.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop
      el.scrollTop = Math.max(0, top - 8)
    } else el.scrollTop = el.scrollHeight
  }, [messages, pending, view, enabled, question])
  useEffect(() => {
    setExpired(false)
    if (!timedReview) return
    const remaining =
      ticket && 'retry' in ticket && ticket.retry
        ? Math.min(60000, ticket.validForMs ?? Date.parse(ticket.expires) - Date.now())
        : 60000
    const id = window.setTimeout(() => setExpired(true), remaining)
    return () => window.clearTimeout(id)
  }, [timedReview, ticket])
  useEffect(() => {
    if (!ticket) return
    // Cancellation is token-specific and cannot withdraw a newer preview.
    return () => {
      if (submitted.current !== ticket.token) void client.cancel(rev, ticket.token).catch(() => {})
    }
  }, [ticket, client, rev])
  const line = (
    s: string,
    user = false,
    sensitive = false,
    privateRevision = sensitive ? rev : undefined,
    publication?: string,
  ) => {
    const entry = { text: s, user, sensitive, privateRevision, publication }
    if (route?.dot) route.dot.append(entry)
    else setMessages((old) => [...old.slice(-29), entry])
  }
  function appendPrivate(text: string, clockAnswer?: boolean) {
    const entry = { text, privateRevision: rev, clockAnswer }
    if (route?.dot) route.dot.append(entry)
    else setMessages((old) => [...old.slice(-29), entry])
    return entry
  }
  function privateLine(text: string) {
    appendPrivate(text)
  }
  const facts = useRoutineFollow({
    client,
    data,
    user: workspace.user,
    route,
    accept,
    display: appendPrivate,
    last: messages.at(-1),
  })
  useRoutineRefresh(
    actions,
    canPlan && enabled && !busy && !card && !question && (view === 'chat' || view === 'routines'),
  )
  const offers = (canPlan ? (data.routines ?? []) : []).flatMap((r) => {
    const offer = recoveryFor(r, data, workspace.user.accessRevision)
    return offer && !skipped.includes(offer.key) ? [offer] : []
  })
  const firstOffer = offers[0]?.key
  useLayoutEffect(() => {
    if (firstOffer && scroll.current && !decision.current) scroll.current.scrollTop = scroll.current.scrollHeight
  }, [firstOffer])
  function reviewYield(offer: NonNullable<ReturnType<typeof recoveryFor>>) {
    if (busy || card || question) return
    const controller = new AbortController()
    request.current?.abort()
    request.current = controller
    run(async () => {
      try {
        const result = await client.propose(rev, offer.item.id, offer.setting, offer.ref)
        if (
          controller.signal.aborted ||
          result.retry?.id !== offer.ref.id ||
          result.retry.date !== offer.ref.date ||
          result.retry.step !== offer.ref.step ||
          result.item.id !== offer.item.id ||
          result.physical !== offer.physical ||
          (result.on ?? result.value) !== (offer.setting.on ?? offer.setting.value) ||
          (result.capability || 'on') !== (offer.setting.capability || 'on')
        ) {
          await client.cancel(rev, result.token).catch(() => {})
          if (!controller.signal.aborted) privateLine('补执行对象已变化，请重新核对。')
          return
        }
        review({ kind: 'switch', result, recovery: offer })
      } catch (e) {
        if (controller.signal.aborted) return
        setSkipped((old) => [...old, offer.key])
        setView('chat')
        privateLine('没有补执行。' + errorText(e))
        accept(await client.dashboard())
      }
    })
  }
  function stopFollow() {
    const note = facts.following ? '已停止在此窗口跟进。原定时任务没有变化。' : '此窗口没有正在跟进的任务。'
    facts.stop()
    privateLine(note)
  }
  function localFact(prompt: string) {
    if (!enabled || busy || card || !prompt) return false
    const memory = memoryRequest(prompt)
    if (memory) {
      setText('')
      line(prompt, true, true)
      const controller = new AbortController()
      request.current?.abort()
      request.current = controller
      run(async () => {
        const fresh = await client.dashboard(controller.signal)
        if (controller.signal.aborted) return
        accept(fresh)
        if (fresh.revision !== rev) return privateLine('记录或授权已变化，请重新核对后再查。')
        if (memory.kind === 'lookup' && memory.list && fresh.tools.memory) return setView('entries')
        const result = answerMemory(memory, fresh)
        if (result.draft) return propose(result.draft, prompt, controller)
        privateLine(result.text)
      })
      return true
    }
    const fact = factRequest(prompt, messages, undefined, data.items)
    if (!fact) return false
    setText('')
    const sensitive = personalRequest(prompt)
    line(prompt, true, sensitive)
    if (fact.kind === 'stop') stopFollow()
    else {
      const controller = new AbortController()
      request.current?.abort()
      request.current = controller
      run(() => facts.read(fact, controller.signal, !sensitive))
    }
    return true
  }
  async function checkHome(signal: AbortSignal) {
    const report = await client.checkup(signal)
    if (signal.aborted) return
    if (report.revision !== rev) return line('授权已更新，请重新核对后再检查。')
    privateLine(report.text)
  }
  function localCheck(prompt: string) {
    if (busy || card) return
    const controller = new AbortController()
    request.current?.abort()
    request.current = controller
    setText('')
    line(prompt, true)
    void run(() => checkHome(controller.signal))
  }
  function review(next: Card) {
    schedule.current = undefined
    setView('chat')

    setPending({ rev, card: next })
  }
  function sync(next: Dashboard, notice: string, sensitive = false, receipt?: Routine) {
    accept(next)
    line(notice, false, sensitive, sensitive ? next.revision : undefined, receipt && signature(receipt))
    route?.dot?.remember(sensitive ? '个人记录已更新，不外发内容。' : '确认结果 ' + notice)
  }
  async function previewRoutine(
    draft: RoutineDraft,
    id?: string,
    signal?: AbortSignal,
    prompt?: string,
    revision?: { implicitDate?: boolean; detached?: boolean; day?: string },
  ) {
    if (!canPlan) return line('请使用管理员账号，在工具权限中开启读取物品与状态。')
    const result = await client.planRoutine(rev, draft, id)
    if (signal?.aborted) {
      await client.cancel(rev, result.token).catch(() => {})
      return
    }
    const implicitDate =
      !id && draft.repeat === 'once' && (revision ? revision.implicitDate : !!prompt && inferredRoutineDate(prompt))
    review({ kind: 'routine', draft, result, id, implicitDate })
    if (revision) {
      const r = result.routine
      const actions = r.actions.map((a, n) => minuteText(a.minute) + ' ' + onText(a.on) + r.targets[n].name)
      const details = actions.length <= 2 ? actions.join('，') : actions[0] + ' 等 ' + actions.length + ' 步'
      const prefix = revision.detached ? '没有可接续的草稿，已按完整指令另拟一条，原任务不变。' : ''
      line(
        prefix +
          (revision.day || r.date || repeatLabel[r.repeat]) +
          ' ' +
          details +
          (id ? '。确认后才替换原任务。' : '。尚未发布。'),
      )
    }
    if (prompt && route?.direct && route.devices)
      route.dot?.remember(dialogueTurn(prompt, '待核对，尚未发布。' + describeRoutine(result.routine)))
  }
  function withdraw(prompt: string) {
    if (!withdrawnRequest(prompt)) return false
    if (busy || !enabled) return true
    schedule.current = undefined
    setQuestion(undefined)
    setPending(undefined)
    setText('')
    line(prompt, true, personalRequest(prompt) || card?.kind === 'note' || card?.kind === 'edit')
    line(withdrawalNotice)
    route?.dot?.remember('用户收回了这次请求，没有执行操作。')
    return true
  }
  function managePlan(prompt: string) {
    if (!enabled || busy || card || !canPlan) return false
    const target = resolveRoutineManagement(prompt, data.routines ?? [], route?.dot?.publishedRoutineId)
    if (!target) return false
    setText('')
    line(prompt, true)
    if (typeof target === 'string') {
      line(target)
      route?.dot?.remember(dialogueTurn(prompt, target))
    } else if (target.op === 'resume') {
      // Restoring is a fresh publication with the usual capability, device,
      // overlap and physical-device checks. A previous grant is never reused.
      const controller = new AbortController()
      request.current?.abort()
      request.current = controller
      void run(() => previewRoutine(draftOf(target.routine), target.routine.id, controller.signal))
    } else {
      review({ kind: 'manage', op: target.op, routine: target.routine })
    }
    return true
  }
  // Filling one slot only needs the active draft and an authoritative home
  // clock. Every result still goes through a fresh, server-validated review.
  function resumeSchedule(prompt: string, active?: Extract<Card, { kind: 'routine' }>) {
    if (!canPlan || !enabled || busy || !prompt) return false
    const prior: ScheduleContext | undefined = active
      ? { kind: 'draft', draft: active.draft, id: active.id, implicitDate: active.implicitDate }
      : schedule.current
    if (!active && prior?.kind === 'target' && !namedReference(prompt, data) && !timedReference(prompt)) return false
    const resume = continueSchedule(prompt, prior, {
      id: route?.dot?.publishedRoutineId,
      access: workspace.user.accessRevision,
      proof: publicationProof(messages),
      focus: facts.focus(),
    })
    if (!resume) return false
    // A failed clock refresh must not discard the device and action.
    // Retain fields only; the old publication ticket is cancelled below.
    schedule.current = prior
    const controller = new AbortController()
    request.current?.abort()
    request.current = controller
    setText('')
    setPending(undefined)
    line(prompt, true)
    function answer(message: string) {
      line(message)
      if (route?.direct && route.devices) route.dot?.remember(dialogueTurn(prompt, message))
    }
    run(async () => {
      try {
        const fresh = await client.dashboard(controller.signal)
        if (controller.signal.aborted) return
        accept(fresh)
        if (
          fresh.revision !== rev ||
          fresh.zone !== data.zone ||
          !fresh.tools.dot ||
          !fresh.tools.inventory ||
          !fresh.tools.enabled
        ) {
          schedule.current = undefined
          return privateLine('家庭或权限已更新，原草稿已停止。请重新核对。')
        }
        if (prior?.kind === 'draft' && !sameDraftTargets(prior.draft, data, fresh)) {
          schedule.current = undefined
          return privateLine('草稿里的设备或房间发生了变化。请重新指定设备，尚未发布。')
        }
        const { draft, id, question, waiting, implicitDate, detached } = resume(fresh)
        schedule.current = waiting
        if (!draft) return answer(question ?? '没能确认是哪件设备，尚未发布。请补充房间和设备名。')
        schedule.current = { kind: 'draft', draft, id, implicitDate }
        const day = reviewDay(draft, fresh, implicitDate, prior)
        await previewRoutine(draft, id, controller.signal, prompt, { implicitDate, detached, day })
      } catch (error) {
        if (!controller.signal.aborted) {
          const held = schedule.current?.kind === 'draft'
          answer('尚未发布。' + errorText(error) + (held ? ' 仍保留这份草稿，可以继续补充。' : ''))
        }
      }
    })
    return true
  }
  function revise(note: string) {
    if (!card || busy) return
    if (withdraw(note)) return
    // Never send the body of a private reminder to a planner.
    if (card.kind === 'note' || card.kind === 'edit') {
      if (card.kind === 'edit' && card.change.op !== 'add') return
      if (Array.from(note).length > 160 || /[\r\n]/.test(note))
        return privateLine('请输入 160 字以内的单行内容，原草案保持不变。')
      if (card.kind === 'note') return review({ ...card, note })
      if (card.change.op === 'add') {
        const change = card.change
        const fragment = change.minute !== null && reviewFragment(note)
        if (fragment && fragment.kind !== 'power') {
          const controller = new AbortController()
          request.current?.abort()
          request.current = controller
          run(async () => {
            const fresh = await client.dashboard(controller.signal)
            if (controller.signal.aborted) return
            accept(fresh)
            if (fresh.revision !== rev || fresh.zone !== data.zone || !fresh.tools.reminders) return
            const result = editReminder(change, fragment, fresh)
            if (typeof result === 'string') return privateLine(result)
            await propose({ kind: 'add', change: result }, note, controller)
          })
          return
        }
        void propose({ kind: 'add', change: { ...card.change, text: note } }, note, new AbortController())
      }
      return
    }
    // A retry cannot change identity, time or value. Decline it before
    // creating an independent command.
    if (card.kind === 'switch' && card.recovery) return
    if (card.kind === 'manage') {
      if (card.op === 'remove' && /^(?:不删了?[，, ]*)?(?:改为|改成|先)?暂停(?:吧|一下)?[。!！]?$/.test(note)) {
        line(note, true)
        if (!card.routine.paused) review({ ...card, op: 'pause' })
        else {
          setPending(undefined)
          line('已放弃删除，这条任务已经暂停。')
        }
        return
      }
      setPending(undefined)
      setText(note)
      line('原任务未变。可补充具体要求后发送。')
      return
    }
    if (card.kind === 'routine') {
      const fragment = reviewFragment(note)
      // A new weekly pattern plus a clock can require scene interpretation.
      const pattern = fragment?.kind === 'calendar' && fragment.repeat && fragment.repeat !== 'once' && fragment.time
      if ((fragment || routineRestatement(note, true)) && !pattern && resumeSchedule(note, card)) return
    }
    if (card.kind === 'routine' && !route?.direct) {
      const next = refineRoutine(card.draft, note, data)
      if (typeof next === 'string') {
        line(next)
        return
      }
      line(note, true)
      setPending(undefined)
      run(() => previewRoutine(next, card.id))
      return
    }
    if (card.kind === 'routine') {
      // The server exchanges this ticket for read-only context. Neither
      // the credential nor the draft's internal IDs are sent to the model.
      submitted.current = card.result.token
      schedule.current = { kind: 'draft', draft: card.draft, id: card.id, implicitDate: card.implicitDate }
      setPending(undefined)
      directMessage(note, note, card.id, { token: card.result.token, draft: card.draft })
      return
    }
    const summary = itemName(card.result.item) + ' ' + describeSetting(card.result)
    setPending(undefined)
    if (route?.direct && route.devices) {
      directMessage(
        ('修改待确认方案，只生成新草案。原方案：' + summary.slice(0, 220) + '。修改要求：' + note).slice(0, 500),
        note,
      )
    } else {
      setText(note)
      line('原方案已拒绝。请补全新的指令后发送。')
    }
  }
  function confirm() {
    if (!card || busy || expired) return
    run(async () => {
      submitted.current = ticket?.token
      if (card.kind === 'manage') {
        const { op, routine } = card
        setPending(undefined)
        const next = await client.manageRoutine(rev, op, routine.id)
        const saved = next.routines?.find((r) => r.id === routine.id)
        if (op === 'pause' ? !saved?.paused : !!saved) throw Error('未核对到任务状态，请刷新后查看。')
        if (op === 'remove' && route?.dot?.publishedRoutineId === routine.id) route.dot.published?.(undefined)
        sync(
          next,
          (op === 'pause' ? '已暂停' : '已删除') +
            '「' +
            routine.title +
            '」' +
            (op === 'pause' ? '，后续步骤不再自动执行。' : '。'),
        )
        if (window.innerWidth >= 1280) workspace.openSchedules?.()
      } else if (card.kind === 'routine') {
        const next = await client.publishRoutine(
          rev,
          card.draft,
          card.result.token,
          card.id,
          card.result.routine.physical === true,
        )
        setPending(undefined)
        const receipt = next.routines?.find((r) => r.id === next.publishedRoutineId)
        route?.dot?.published?.(receipt?.id)
        sync(
          next,
          '已发布 · ' + describeRoutine(card.result.routine) + '。可在「场景模式」查看和暂停，在 Dot「定时任务」修改。',
          false,
          receipt,
        )
        if (window.innerWidth >= 1280) workspace.openSchedules?.()
      } else if (card.kind === 'switch') {
        setPending(undefined)
        let proof: string
        try {
          const response = await client.switch(rev, card.result)
          proof = checkedReceipt(
            response,
            card.result.token,
            card.result.on ?? card.result.value,
            card.result.item.id,
            card.result.capability || 'on',
          )
        } catch (e) {
          if (card.recovery) setSkipped((old) => [...old, card.recovery!.key])
          const status = (e as { status?: number })?.status
          const reason =
            status && [400, 403, 404, 409].includes(status)
              ? '这次未执行。' + errorText(e)
              : '暂时无法确认结果，请先核对操作记录和设备读数，不要重复发送。'
          line(reason)
          route?.dot?.remember('确认结果 ' + reason)
          accept(await client.dashboard())
          return
        }
        const receipt = [
          itemName(card.result.item),
          card.recovery ? '已按你的确认补执行' : '已执行',
          proof,
          describeSetting(card.result),
        ].join(' · ')
        line(receipt)
        route?.dot?.remember('用户已确认设备操作，执行回执已核实。当前状态需另行查询。')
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
          true,
        )
      }
    }, true)
  }
  async function propose(action: ToolIntent, prompt: string, controller: AbortController) {
    switch (action.kind) {
      case 'attach':
        return line('请在智能助手中选择导入。')
      case 'say':
        // The local interpreter can return inventory readings and private notes in plain text.
        return privateLine(action.text)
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
        const result = await client.propose(rev, action.item.id, action)
        if (controller.signal.aborted) {
          await client.cancel(rev, result.token)
          return
        }
        return review({ kind: 'switch', result })
      }
      case 'inspect': {
        const info = await client.insights(action.item.id)
        if (controller.signal.aborted) return
        const readings = info.readings.map((r) => readText(r, data.zone)).join('\n')
        return privateLine(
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

  const openScene = () => {
    workspace.openSchedules?.()
    if (window.innerWidth < 1280) onClose()
  }
  const currentCanvas = () =>
    workspace.user.role === 'admin' && tools.trace && workspace.canEdit
      ? editorContext(workspace, tools.inventory)
      : undefined
  function ask(prompt: string) {
    if (!enabled || busy || question || !prompt) return
    if (withdraw(prompt)) return
    setQuestion({
      mode,
      prompt,
      canvas: currentCanvas(),
      history: previewQuestions(messages),
    })
  }
  function directMessage(
    prompt: string,
    revising?: string,
    editingId?: string,
    editingPreview?: InferenceInput['editingPreview'],
  ) {
    if (!enabled || busy || (card && !revising) || !prompt || !route?.direct || !route.target?.configured) return
    const continuation = !revising ? resumeRevision(prompt, data, messages) : undefined
    const prior = revising
      ? undefined
      : (continuation?.prior ?? routineEdit(prompt, data, route.dot?.publishedRoutineId))
    if (typeof prior === 'string') {
      setText('')
      line(prompt, true)
      line(prior)
      route.dot?.remember(dialogueTurn(prompt, prior))
      return
    }
    const history = (route.dot?.historyFor?.(prompt) ?? route.dot?.history ?? []).map(followHistory)
    const id = editingId ?? prior?.id
    const receipt = route.dot?.publishedRoutineId
    const contextRoutineId =
      !id &&
      !revising &&
      route.devices &&
      canPlan &&
      tools.schedule &&
      receipt &&
      data.routines?.some((r) => currentRoutine(r, receipt, workspace.user.accessRevision, data.zone)) &&
      taskContextNeeded(prompt)
        ? receipt
        : undefined
    const input = inferInput(
      { mode, prompt, history, target: route.target },
      { inventory: route.devices && tools.inventory, history: true },
    )
    submitTask(
      { ...input, dialogue: true, editingRoutineId: id, editingPreview, contextRoutineId },
      route.session,
      revising,
      editingPreview?.draft ?? prior,
      continuation?.request,
    )
  }
  function submitTask(
    input: InferenceInput,
    session?: number,
    display?: string,
    prior?: RoutineDraft,
    continuedRequest?: string,
  ) {
    const editingId = input.editingRoutineId
    if ((!question && !session) || busy) return
    const controller = new AbortController()
    request.current?.abort()
    request.current = controller
    run(async () => {
      let recorded = false
      const prompt = display ?? input.prompt
      let sensitive = !!input.memory || personalRequest(prompt)
      const remember = (answer: string) => {
        if (session && !sensitive) route?.dot?.remember(dialogueTurn(prompt, answer))
      }
      try {
        setPlanning(controller)
        const proposal = await client.infer(rev, input, controller.signal).finally(() => setPlanning(undefined))
        if (controller.signal.aborted) return
        setQuestion(undefined)
        setText('')
        sensitive ||= proposal.tool === 'remember' || proposal.tool === 'remind' || proposal.tool === 'note'
        line(prompt, true, sensitive)
        recorded = true
        if (proposal.tool === 'task_result' || proposal.tool === 'follow_result') {
          const fact = factRequest(prompt, messages, proposal, data.items)
          if (!fact || !input.inventory) {
            const note = '你想查哪条任务或哪台设备的状态？'
            remember(note)
            return line(note)
          }
          if (fact.kind === 'stop') return stopFollow()
          return await facts.read(fact, controller.signal, !!session && !sensitive)
        }
        if (
          (proposal.tool === 'switch' ||
            proposal.tool === 'routine' ||
            proposal.tool === 'remind' ||
            proposal.tool === 'remember' ||
            proposal.tool === 'note') &&
          !prior &&
          !display &&
          readOnlyTurn(input.prompt)
        ) {
          const note = '这次没有执行新操作。你想查哪台设备的状态或哪条任务的执行结果？'
          line(note)
          remember(note)
          return
        }
        if (proposal.evidence) {
          const { room, name, readings } = proposal.evidence
          const title = ['已查询', room, name].filter(Boolean).join(' · ')
          const record = readings.map((r) => readText(r, data.zone)).join('\n')
          privateLine(title + '\n' + (record || '暂无可核实的读数。'))
        }
        if (proposal.tool === 'check_home') return await checkHome(controller.signal)
        if (proposal.tool === 'list_routines') {
          // A tool result is never a navigation request. Keep the user in
          // chat; only an explicit UI action or list command opens the panel.
          if ((wantsRoutine(prompt) && !/(查看|列表|哪些|几个|几条)/.test(prompt)) || prior || display) {
            const note = '没有修改任务。请在这里继续补充要调整的时间或步骤。'
            line(note)
            remember(note)
            return
          }
          const latest = await client.dashboard()
          if (!controller.signal.aborted) {
            accept(latest)
            if (latest.revision !== rev || !latest.tools.dot || !latest.tools.inventory)
              return privateLine('权限已变化，请重新核对。')
            const routines = latest.routines ?? []
            privateLine(
              routines.length
                ? '共有 ' +
                    routines.length +
                    ' 条定时任务，其中 ' +
                    routines.filter((r) => r.paused).length +
                    ' 条已暂停。点击上方「定时任务」查看详情。'
                : '当前没有定时任务。',
            )
            remember('已在窗口内答复任务清单查询，没有修改任务。')
          }
          return
        }
        const source = input.model + ' · ' + proposal.steps + ' 轮'
        if (
          session &&
          canPlan &&
          !editingId &&
          !prior &&
          !display &&
          !sensitive &&
          !proposal.evidence &&
          !readOnlyTurn(prompt)
        ) {
          if (proposal.tool === 'reply' && proposal.clockChoice) {
            const choice = proposal.clockChoice
            const alternative = reviewTimedReply(prompt, { ...proposal, clockReference: choice }, data)
            if (alternative) {
              const action = alternative.actions[0]
              const item = data.items.find((i) => i.id === action.itemId)!
              schedule.current = {
                kind: 'draft',
                draft: alternative,
                alternative,
                implicitDate: inferredRoutineDate(prompt),
              }
              const note =
                '模型提议的时间和住宅时间不一致。你是想在 ' +
                choice.date +
                ' ' +
                choice.clock +
                ' ' +
                onText(action.on) +
                itemName(item) +
                ' 吗？回复“对”可查看草稿，尚未发布。'
              remember(note)
              return line(note)
            }
          }
          const draft = reviewTimedReply(prompt, proposal, data)
          if (draft) {
            await previewRoutine(draft, undefined, controller.signal, prompt)
            if (controller.signal.aborted) return
            const note = '模型只返回了文字。已按住宅时间和你的原话核对草案，尚未发布。'
            line(note)
            if (!route?.devices) remember(note)
            return
          }
        }
        if (session && proposal.tool !== 'routine') {
          const summary =
            proposal.tool === 'reply'
              ? proposal.text
              : proposal.tool === 'switch'
                ? '待确认设备 ' + (data.items.find((i) => i.id === proposal.itemId)?.name || '') + '，未执行。'
                : '已提出方案，是否执行以确认结果为准'
          remember(proposal.evidence ? '查询了设备记录，具体读数仅在窗口内显示。' : summary)
        }
        if (proposal.tool === 'reply') {
          const responseText = source + '\n' + proposal.text
          if (proposal.evidence || sensitive) privateLine(responseText)
          else if (session && route?.dot && editingId && !display && awaitingRevision(input.prompt)) {
            route.dot.append({ text: responseText, waitingRoutineId: editingId })
          } else line(responseText)
          return
        }
        if (reminderOnly(input.prompt) && (proposal.tool === 'switch' || proposal.tool === 'routine'))
          return line('你要求的是提醒，模型却提出了设备控制，已停止。请让它只设置提醒。')
        if (proposal.tool === 'routine') {
          // Reviews are proposals, never receipts. A one-off external
          // preview does not implicitly share or replace a saved routine.
          const requestText = continuedRequest ?? display ?? input.prompt
          if (!session && routineEdit(input.prompt, data, route?.dot?.publishedRoutineId))
            return line(
              '要修改定时任务，请打开「定时任务」选择原任务，或在全程 AI 中直接说明修改要求。这次没有新建任务。',
            )
          const mismatch = checkRevision(requestText, data, proposal.routine, prior, proposal.plannedAt)
          if (mismatch) {
            line(mismatch)
            remember(mismatch)
            return
          }
          const changed = !prior
            ? proposalTitle(proposal.routine, requestText, data.items)
            : !/标题|改名|命名/.test(requestText)
              ? { ...proposal.routine, title: prior.title }
              : proposal.routine
          await previewRoutine(changed, editingId, controller.signal, session && !sensitive ? prompt : undefined)
          if (controller.signal.aborted) return
          const note = editingId ? '已拟好修改，确认后会替换原任务。' : '已拟好时间和步骤，请核对后再发布。'
          line(source + ' · ' + note)
          if (!route?.devices) remember(note)
          return
        }
        if (wantsRoutine(input.prompt) || editingId || input.prompt.startsWith('修改定时流程'))
          return line('未收到可发布的流程。请补充日期与目标，设备保持原状。')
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
              ? { kind: 'switch', item, ...settingFields(proposal) }
              : { kind: 'inspect', item }
        await propose(action, input.prompt, controller)
      } catch (e) {
        if (controller.signal.aborted) return
        setQuestion(undefined)
        if (!recorded) {
          line(prompt, true, sensitive)
          setText('')
        }
        const reason = errorText(e)
        line(reason, false, sensitive)
        remember('这一步没能完成。' + reason)
      }
    })
  }
  function send(value: string) {
    const prompt = value.trim()
    if (!prompt || busy || card || !enabled) return
    line(prompt, true, personalRequest(prompt))
    setText('')
    const controller = new AbortController()
    request.current?.abort()
    request.current = controller
    run(async () => {
      try {
        const current =
          wantsRoutine(prompt) ||
          routineEdit(prompt, data, route?.dot?.publishedRoutineId) ||
          /提醒|安全|微波炉|未关|没关|灯|回家|任务|开着/.test(prompt)
            ? await client.dashboard()
            : data
        if (controller.signal.aborted) return
        if (current !== data) accept(current)
        if (current.revision !== rev) return line('授权或记录已更新，请核对后再发送。')
        if (/微波炉|安全检查|哪些.*没关|有没有.*未关|还有.*开着/.test(prompt)) {
          const warnings = (current.notices ?? []).filter((n) => n.kind === 'safety')
          return line(
            warnings.length
              ? warnings
                  .map((n) => (current.items.find((i) => i.id === n.itemId)?.name ?? '设备') + ' · ' + n.text)
                  .join('\n')
              : '当前没有可见的未关提示。未接入或无读数的电器仍需现场核对。',
          )
        }
        const prior = routineEdit(prompt, current, route?.dot?.publishedRoutineId)
        if (typeof prior === 'string') return line(prior)
        if (prior) {
          const revised = refineRoutine(prior, revisionNote(prompt, prior), current)
          if (typeof revised === 'string') return line(revised)
          return await previewRoutine(revised, prior.id, controller.signal)
        }
        const draft = localRoutine(prompt, current)
        if (typeof draft === 'string') return line(draft)
        if (draft) {
          if (/回家|到家/.test(prompt))
            line(
              '已按现有可定时设备拟定，默认按下午到家估算。' +
                (!current.items.some((i) => i.schedulable && i.typeKey === 'smart_window')
                  ? '没有可用电动推窗器，未安排开窗。'
                  : ''),
            )
          return await previewRoutine(draft, undefined, controller.signal, prompt)
        }
        const action = interpret(mode, immediateControlText(prompt), current)
        await propose(action, prompt, controller)
      } catch (e) {
        if (!controller.signal.aborted) line(errorText(e))
      }
    })
  }
  const jump = (v: View) => {
    if (busy || card) return
    setView(v)
    if (v === 'routines') void run(async () => accept(await client.dashboard()))
  }
  const outbound = question && (
    <InferenceReview
      key={route?.target?.provider + '/' + route?.target?.model}
      target={route?.target}
      question={question}
      data={data}
      busy={busy}
      onStop={planning ? () => planning.abort() : undefined}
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
            {
              {
                routines: '定时任务',
                memory: '物品记忆',
                trace: '精细描图',
                entries: '私人记忆',
                reminders: '今日提醒',
              }[view]
            }
          </strong>
          <span className="ml-auto text-xs text-text-muted">{data.now.slice(11, 16)} · 住宅时间</span>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-4 text-sm">
          {view === 'routines' && !!data.routines?.length && workspace.openSchedules && (
            <Button type="button" size="xs" variant="soft" className="mb-2" onClick={openScene} disabled={busy}>
              查看场景模式
            </Button>
          )}
          {view === 'routines' && (
            <RoutineList
              routines={data.routines ?? []}
              busy={busy}
              onRefresh={() => run(async () => accept(await client.dashboard()))}
              onPause={(r) => actions.change(() => client.manageRoutine(rev, 'pause', r.id), '已暂停。')}
              onDelete={(r) => actions.change(() => client.manageRoutine(rev, 'remove', r.id), '已删除任务。')}
              onEdit={(r) => run(() => previewRoutine(draftOf(r), r.id))}
              reviewYield={(r) => {
                const offer = recoveryFor(r, data, workspace.user.accessRevision)
                if (offer) return () => reviewYield(offer)
              }}
            />
          )}
          {view === 'memory' && tools.inventory && <AgentMemory {...actions} />}
          {view === 'reminders' && tools.reminders && <AgentReminders {...actions} />}
          {view === 'entries' && tools.memory && (
            <div className="space-y-2">
              <p className="text-xs leading-relaxed text-text-secondary">
                智能助手和 Dot 都可以查你的私人记录。试试问「备用钥匙放在哪儿？」提醒按设置的时间单独处理。
              </p>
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
  if (canPlan) options.push(['routines', '定时任务'])
  if (tools.reminders) options.push(['reminders', '今日提醒' + (due ? ' ' + due : '')])
  if (tools.memory) options.push(['entries', '私人记忆'])
  if (tools.inventory) options.push(['memory', '物品记忆'])
  return (
    <>
      {!card && (
        <div className="flex shrink-0 flex-wrap gap-1 px-3 pt-2">
          {options.map(([key, title]) => (
            <Button size="xs" variant="ghost" disabled={busy} key={key} onClick={() => jump(key)}>
              {title}
            </Button>
          ))}
          {route?.dot && messages.length > 0 && (
            <Button
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                facts.stop()
                schedule.current = undefined
                route.dot?.clear()
              }}
            >
              清空对话
            </Button>
          )}
          {facts.following && (
            <Button size="xs" variant="ghost" onClick={stopFollow}>
              停止跟进
            </Button>
          )}
        </div>
      )}
      <div
        ref={scroll}
        role="log"
        aria-label="Dot 对话记录"
        className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-3 py-3 text-sm"
        aria-live="polite"
      >
        {(!tools.inventory || !tools.control) && (
          <p className="rounded-lg border border-border-default bg-bg-app px-3 py-2 text-xs leading-5 text-text-secondary">
            即时设备控制未开启。
            {tools.inventory
              ? '仍可查询设备读数' + (canPlan && tools.schedule ? '和定时任务回执。' : '。')
              : '查看设备状态需要「读取物品与状态」权限。'}
          </p>
        )}
        {(data.notices ?? []).map((n) => {
          const item = data.items.find((i) => i.id === n.itemId)
          const id = n.itemId + n.text
          if (!item || dismissed.includes(id)) return null
          return (
            <section key={id} className="space-y-2 rounded-xl border border-border-default bg-bg-app p-3 text-xs">
              <strong>
                {n.kind === 'safety' ? '未关检查' : '习惯建议'} · {itemName(item)}
              </strong>
              <p>{n.text}</p>
              <div className="flex gap-2">
                {n.kind === 'habit' &&
                  n.on != null &&
                  tools.control &&
                  ['lamp', 'ceiling_light', 'desk_lamp', 'light_strip', 'fan', 'purifier'].includes(item.typeKey) && (
                    <Button
                      size="xs"
                      disabled={busy || !!card}
                      onClick={() =>
                        run(() => propose({ kind: 'switch', item, on: n.on! }, n.text, new AbortController()))
                      }
                    >
                      核对并{onText(n.on)}
                    </Button>
                  )}
                <Button size="xs" variant="ghost" onClick={() => setDismissed((old) => [...old, id])}>
                  本次知道了
                </Button>
              </div>
            </section>
          )
        })}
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
              今天需要我安排什么？
            </h3>
            <p className="text-xs leading-relaxed text-text-secondary">
              按住宅时区 {data.zone} 安排。提醒仅通知，定时任务确认发布后由服务端执行。
            </p>
            {[
              ...(canPlan ? ['帮我每天 9:00 关灯', '帮我配置一套5回家流程'] : []),
              '每天 21:30 提醒我关灯',
              '记住 备用钥匙在玄关',
              '查看习惯建议',
            ].map((s) => (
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
        {transcript.more}
        {transcript.rows.map((m, n) => (
          <div
            key={n + transcript.start}
            className={
              'w-fit max-w-[95%] whitespace-pre-wrap break-words rounded-xl px-3 py-2 text-[13px] leading-relaxed ' +
              (m.user ? 'ml-auto bg-accent-soft text-text-primary' : 'border border-border-default bg-bg-app')
            }
          >
            {m.text}
          </div>
        ))}
        {!card &&
          !question &&
          offers.map((offer) => (
            <section
              key={offer.key}
              aria-label="定时任务让位"
              className="space-y-2 break-words rounded-xl border border-accent-border bg-bg-app p-3 text-[13px] leading-relaxed"
            >
              <strong>
                {offer.at} · {itemName(offer.item)} · 未{offer.action}
              </strong>
              <p>
                检测到你之前的手动操作，Dot 让位了。要现在{offer.action}
                {offer.physical ? '这台真机' : '这台设备'}吗？
              </p>
              <p className="text-xs text-text-secondary">
                {offer.before} 前可以补执行。{offer.after}
              </p>
              <div className="flex flex-wrap gap-2">
                <Button size="xs" disabled={busy} onClick={() => reviewYield(offer)}>
                  核对并{offer.action}
                </Button>
                <Button
                  size="xs"
                  disabled={busy}
                  variant="ghost"
                  onClick={() => {
                    setSkipped((old) => [...old, offer.key])
                    privateLine('已保留手动选择，没有补执行这一步。')
                  }}
                >
                  保持现状
                </Button>
              </div>
            </section>
          ))}
        {card && (
          <div
            ref={decision}
            aria-label="Dot 方案确认"
            className="space-y-2 rounded-xl border border-accent-border bg-bg-app p-3"
          >
            {card.kind === 'manage' ? (
              <>
                <strong>{card.op === 'pause' ? '暂停这条任务？' : '删除这条任务？'}</strong>
                <RoutineSummary routine={card.routine} />
                <p className="text-xs leading-relaxed text-text-secondary">
                  {card.op === 'pause'
                    ? '暂停后保留配置，可以核对后恢复。'
                    : '删除后无法恢复。想保留设置，可以在下方输入“改为暂停”。'}
                  已下发的动作不会撤回。
                </p>
              </>
            ) : card.kind === 'routine' ? (
              <>
                <RoutineSummary routine={card.result.routine} />
                <p className="text-xs leading-relaxed text-text-secondary">
                  {card.result.routine.physical
                    ? '包含真实米家台灯。授权后，Dot 将按以上时间自动开关真机，之后不再逐次询问。'
                    : '确认后授权 Dot 按时自动操作以上模拟设备，关闭页面仍会运行。'}
                  服务休眠时可能错过，不会补发。
                  {card.id
                    ? data.routines?.find((r) => r.id === card.id)?.paused
                      ? '原任务已暂停，发布将替换并重新启用它。'
                      : '发布将替换原任务。'
                    : ''}
                </p>
              </>
            ) : card.kind === 'switch' ? (
              <>
                {card.recovery && (
                  <p>
                    补执行 {card.recovery.at} 的定时操作。仅覆盖你本人的这次手动接管。{card.recovery.after}
                  </p>
                )}
                <p>{itemName(card.result.item)}</p>
                <strong className="text-accent">{describeSetting(card.result)}</strong>
                <p className="text-xs">
                  {card.result.physical ? '将操作真实米家台灯，请确认现场情况。' : '仅操作这台模拟设备。'}
                  {card.recovery
                    ? '请在 ' + card.recovery.before + ' 前确认，确认卡最多保留 60 秒。'
                    : '本次确认 60 秒内有效。'}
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
            <DecisionActions
              key={timedReview ?? (card.kind === 'note' ? card.note : card.kind === 'edit' ? card.summary : card.kind)}
              busy={busy}
              disabled={expired}
              onConfirm={confirm}
              onReject={() => {
                schedule.current = undefined
                setPending(undefined)
                if (card.kind === 'switch' && card.recovery) setSkipped((old) => [...old, card.recovery!.key])
                line('已拒绝，未执行。')
                route?.dot?.remember('用户拒绝了上一方案，未执行。')
              }}
              onRevise={
                (card.kind === 'switch' && card.recovery) || (card.kind === 'edit' && card.change.op !== 'add')
                  ? undefined
                  : revise
              }
              hint={
                card.kind === 'edit' && card.change.op === 'add' && card.change.minute !== null
                  ? '改成今天、提前十分钟，或输入新正文…'
                  : card.kind === 'note' || card.kind === 'edit'
                    ? '输入替换后的完整内容，仅更新草案…'
                    : card.kind === 'routine'
                      ? '只说要改的部分，例如改成今天、提前十分钟…'
                      : card.kind === 'manage' && card.op === 'remove'
                        ? '改为暂停，或输入其他要求…'
                        : undefined
              }
              danger={
                (card.kind === 'manage' && card.op === 'remove') ||
                (card.kind === 'routine' && card.result.routine.physical) ||
                (card.kind === 'switch' && card.result.physical) ||
                (card.kind === 'edit' && card.change.op === 'remove')
              }
              confirm={
                card.kind === 'manage'
                  ? card.op === 'pause'
                    ? '确认暂停'
                    : '确认删除'
                  : card.kind === 'routine'
                    ? card.result.routine.physical
                      ? '授权真机并发布'
                      : '确认发布'
                    : card.kind === 'switch'
                      ? card.recovery
                        ? '确认强制' + card.recovery.action + (card.result.physical ? '真机' : '')
                        : card.result.physical
                          ? '确认操作真机'
                          : '确认执行'
                      : card.kind === 'edit' && card.change.op === 'remove'
                        ? '确认删除'
                        : '确认保存'
              }
            />
          </div>
        )}
      </div>
      <form
        hidden={!!card}
        className="shrink-0 space-y-2 border-t border-border-default p-2"
        onSubmit={(e) => {
          e.preventDefault()
          const prompt = text.trim()
          if (withdraw(prompt) || resumeSchedule(prompt)) return
          if (factRequest(prompt)?.kind !== 'clock') schedule.current = undefined
          if (managePlan(prompt)) return
          if (openScheduleList(prompt) && canPlan) {
            setText('')
            return jump('routines')
          }
          if (isHomeCheck(text)) return localCheck(text.trim())
          if (localFact(text.trim())) return
          if (route?.direct) directMessage(text.trim())
          else send(text)
        }}
      >
        {!card && (
          <div className="flex items-center justify-between gap-1 text-xs text-text-secondary">
            {planning ? (
              <>
                <span role="status">Dot 正在思考…</span>
                <Button type="button" size="xs" onClick={() => planning.abort()}>
                  停止生成
                </Button>
              </>
            ) : (
              <>
                <SkillPicker
                  mode="dot"
                  client={client}
                  disabled={busy}
                  direct={!!route?.direct}
                  onChoose={setText}
                  check={() => localCheck('离家检查')}
                />
                <span className="truncate">{route?.direct ? '全程 AI' : '本地处理'}</span>
                <Button type="button" size="xs" disabled={busy || !text.trim()} onClick={() => ask(text.trim())}>
                  {route?.direct ? '附加内容预览' : '模型外发预览'}
                </Button>
              </>
            )}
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
