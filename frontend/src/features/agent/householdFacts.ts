import { searchNotes } from '../mascot/threadRecall'
import { itemName, type AgentClient, type Dashboard } from './client'
import { interpret, type ToolIntent } from './intent'
import { factRequest, readDotFact } from './dotFacts'

type NoteDraft = Extract<ToolIntent, { kind: 'note' | 'add' }>
type Recall = { kind: 'lookup'; query: string; list: boolean } | { kind: 'write'; text: string }

// Only explicitly stored facts have cross-role scope. An ordinary chat question
// about an earlier turn stays in that thread. Never consult a model to decide
// whether to send private notes to a provider.
export function memoryRequest(text: string): Recall | undefined {
  const s = text
    .normalize('NFKC')
    .trim()
    .replace(/^(?:请|麻烦|帮我|给我)+/, '')
    .replace(/[。！!?？]+$/, '')
  if (
    /^(?:记住|记下|备忘(?!录)|记录(?!里|中))(?!了什么|了吗|过什么|什么|有哪些|列表|[里中]).+/.test(s) &&
    !/提醒/.test(s)
  )
    return { kind: 'write', text: s }
  if (/提醒我|给我定时|通知我/.test(s)) return
  if (/^(?:查看|查一下|查询|我的|列出|显示|你)?(?:我的)?(?:私人记忆|记忆|笔记|便签|备忘录|记住了什么)$/.test(s))
    return { kind: 'lookup', query: '', list: true }
  const saved =
    /(?:记忆里|记忆中|私人记忆|我的记忆|备忘|笔记|备注|我让.{0,8}记住|记录里|保存过|我(?:的|平时)?.{0,8}偏好|我(?:平时)?喜欢什么)/.test(
      s,
    )
  const where =
    /(?:我把.+(?:放|收|藏).{0,2}哪|.+(?:放在|收到|放到|搁在|放|藏在)哪|我的.+在哪)/.test(s) &&
    !/合适|建议|应该|比较好|怎么布置/.test(s)
  if (!saved && !where) return
  if (/^(?:删除|清空|忘掉|忘记|移除|改掉|更改|修改|取消)/.test(s)) return { kind: 'lookup', query: '', list: false }
  if (/^(?:怎么|如何|能否|可以|为什么|你会|你能).*(?:记忆|备忘|笔记|备注)/.test(s)) return
  const query = s
    .replace(
      /我让.{0,8}?记住|记忆里|记忆中|私人记忆|备忘录?|笔记|备注|记录里|保存过|放在哪[里儿]?|在哪[里儿]?|放哪[里儿]?|查一下|查询|看看|查看|找找|之前|我给|我把|我的|平时|什么|哪些|怎么|的|呢|是|了|吗|有/g,
      ' ',
    )
    .trim()
  return { kind: 'lookup', query, list: false }
}

type RecordHit = { source: string; text: string }
const noResult = '没查到相关的已保存记录。可以换个关键词，或说“记住……”来新增一条私人记忆。'
export function answerMemory(request: Recall, d: Dashboard): { text: string; draft?: NoteDraft } {
  const t = d.tools
  if (!t.enabled || !t.inventory || !t.memory || !t.dot)
    return { text: '需要开启 Dot、读取物品与状态和私人记忆，才能在两个助手中使用已保存的记录。' }
  if (request.kind === 'write') {
    const action = interpret('dot', request.text, d)
    if (action.kind === 'note' || (action.kind === 'add' && action.change.minute === null)) {
      const body = action.kind === 'note' ? action.note : action.change.text
      if (!body.trim() || Array.from(body).length > 160 || /[\r\n]/.test(body))
        return { text: '请将记忆写在一行内，最多 160 字。' }
      const label = action.kind === 'note' ? '更新「' + itemName(action.item) + '」备注' : '保存私人记忆'
      return { text: label + ' · ' + body, draft: action }
    }
    return { text: action.kind === 'say' ? action.text : '请说明需要记住的内容。' }
  }
  if (!request.list && !request.query)
    return { text: '可以在 Dot 的「私人记忆」或「物品记忆」查看和管理已保存的内容。' }
  const notes: RecordHit[] = [
    ...(d.entries ?? []).filter((e) => e.minute === null).map((e) => ({ source: '私人记忆', text: e.text })),
    ...d.items.filter((i) => !!i.memo?.note).map((i) => ({ source: itemName(i) + ' · 备注', text: i.memo.note })),
  ]
  if (!notes.length) return { text: noResult }
  const describe = (n: RecordHit) => (n.source === '私人记忆' ? '' : n.source + ' ') + n.text
  const normalized = (s: string) => s.normalize('NFKC').replace(/\s+/g, '').toLowerCase()
  const key = normalized(request.query)
  const exact = notes.filter((n) => normalized(describe(n)).includes(key))
  const matches = request.list
    ? notes.slice().reverse()
    : exact.length
      ? exact
      : searchNotes(notes, request.query, describe)
          .slice(0, 3)
          .map(({ index }) => notes[index])
  if (!matches.length) return { text: noResult }
  const title = request.list ? '已保存的记录' : exact.length ? '找到匹配的已保存记录' : '找到可能相关的记录，请核对'
  return {
    text:
      title +
      '（仅你可见）\n' +
      matches
        .slice(0, 3)
        .map((n) => n.source + ' · ' + n.text)
        .join('\n') +
      (matches.length > 3 ? '\n还有 ' + (matches.length - 3) + ' 条，可在 Dot 查看全部。' : ''),
  }
}

export function saveMemory(client: Pick<AgentClient, 'journal' | 'save'>, revision: number, draft: NoteDraft) {
  return draft.kind === 'note'
    ? client.save(revision, draft.item.id, { ...draft.item.memo, note: draft.note })
    : client.journal(revision, draft.change)
}

// Agent and Dot resolve a task reference against the same current dashboard.
// Keep a live state reading, a receipt and a conversation turn distinct.
export function sharedRequest(
  prompt: string,
  history: { role: 'user' | 'assistant'; text: string }[],
  receipt?: string,
) {
  const memory = memoryRequest(prompt)
  if (memory) return { memory }
  const fact = factRequest(
    prompt,
    history.slice(-2).map((m) => ({ user: m.role === 'user', text: m.text })),
  )
  if (
    fact &&
    (fact.kind === 'clock' ||
      (fact.kind === 'state' && receipt) ||
      (fact.kind === 'result' && (fact.diagnose || receipt || /定时|任务|流程|回执/.test(prompt))))
  )
    return { fact, receipt }
}

export function resolveShared(
  request: NonNullable<ReturnType<typeof sharedRequest>>,
  data: Dashboard,
  access?: string,
): ReturnType<typeof answerMemory> {
  if (request.memory) return answerMemory(request.memory, data)
  const answer = readDotFact(request.fact, data, request.receipt, access)
  return { text: answer.text + (answer.context ? '\n可在 Dot 核对是否还能补执行。' : '') }
}
