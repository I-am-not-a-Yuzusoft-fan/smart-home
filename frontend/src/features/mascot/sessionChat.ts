import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { accessSignal } from '../../api/sessionBoundary.ts'
import type { TranscriptEntry } from './approval.ts'

type Model = { provider: string; model: string; personal: boolean }
export function channelKey(scope: string, login: string, target?: Model) {
  return 'smarthome:butler-v4:' + JSON.stringify([scope, login, target ? 'api' : 'local'])
}

export type SessionLine = TranscriptEntry & { privateRevision?: number; outcome?: string }
type Turn = { user: string; assistant: string }
const cap = (s: string) => s.slice(0, 4000).replace(/[\uD800-\uDBFF]$/, '')
export function safeLines(value: unknown): SessionLine[] {
  if (!Array.isArray(value)) return []
  const lines: SessionLine[] = []
  for (const v of value.slice(-160)) {
    if (!v || typeof v !== 'object') continue
    const { id, role, text, createdAt, privateRevision, outcome } = v
    if (privateRevision !== undefined) {
      if (lines.at(-1)?.role === 'user') lines.pop()
      continue
    }
    if (
      (role !== 'user' && role !== 'assistant') ||
      typeof text !== 'string' ||
      !text.trim() ||
      typeof id !== 'string' ||
      !Number.isFinite(createdAt)
    )
      continue
    // Display-only allowlist. No preview, proposal, ticket, image or actuator state.
    const summary = role === 'assistant' && typeof outcome === 'string' && outcome ? text + '\n' + outcome : text
    lines.push({ id: id.slice(0, 100), role, text: cap(summary), createdAt })
  }
  return lines
}

function recall(turns: Turn[], prompt: string) {
  const recent = turns.slice(-4)
  if (
    turns.length <= 4 ||
    !/记不记得|还记得|记忆|你忘|说了|之前|前面|提过|说过|刚开始|最早|第一条|上次|回忆/.test(prompt)
  )
    return recent
  const older = turns.slice(0, -4)
  const terms = new Set(
    prompt
      .replace(/还记得|之前|说过|前面|上次|提过|记不记得|你没有记忆吗|说了是/g, ' ')
      .match(/(?=([\u4e00-\u9fa5]{2}))\1|[a-z0-9]{2,}/gi),
  )
  let best = /刚开始|最早|第一条/.test(prompt) ? older[0] : undefined
  let score = 0
  if (!best)
    for (const turn of older) {
      const shared = [...terms].reduce(
        (n, t) => n + (turn.user.includes(t) ? 2 : turn.assistant.includes(t) ? 1 : 0),
        0,
      )
      if (shared > 0 && shared >= score) {
        best = turn
        score = shared
      }
    }
  return best ? [best, ...recent.slice(-3)] : recent
}

// Derive API context from the same safe conversation the person sees. Both
// unsuccessful exchanges and clarification answers are real chat turns.
function pairedTurns(entries: SessionLine[]): Turn[] {
  const turns: Turn[] = []
  let user = ''
  let answer = ''
  const flush = () => {
    if (user && answer && !answer.startsWith('已停止等待')) turns.push({ user, assistant: cap(answer) })
  }
  for (const entry of safeLines(entries)) {
    if (entry.role === 'user') {
      flush()
      user = entry.text
      answer = ''
    } else if (user) answer += (answer ? '\n' : '') + entry.text
  }
  flush()
  return turns
}

// Recalled messages may help the model answer a question. Never splice
// nonconsecutive messages into the editor's sequence of actual commands.
export function contextTurns(entries: SessionLine[], prompt = ''): Turn[] {
  return recall(pairedTurns(entries), prompt)
}

export function recentTurns(entries: SessionLine[]): Turn[] {
  return pairedTurns(entries).slice(-4)
}

export function readTab(key: string): unknown {
  try {
    return JSON.parse(sessionStorage.getItem(key) ?? 'null')
  } catch {
    return null
  }
}
export function writeTab(key: string, value: unknown) {
  try {
    if (value === undefined) sessionStorage.removeItem(key)
    else sessionStorage.setItem(key, JSON.stringify(value))
  } catch {
    /* In-memory only if storage is disabled. */
  }
}

// The active state changes synchronously with the route. A late callback from
// an older chat can never append to the new one, even if it resolves on switch.
export function useThread<T>(key: string, decode: (value: unknown) => T): [T, Dispatch<SetStateAction<T>>] {
  const cache = useRef(new Map<string, T>())
  const [signal] = useState(accessSignal)
  const load = () => ({ key, data: cache.current.get(key) ?? decode(readTab(key)) })
  const [current, update] = useState(load)
  const visible = current.key === key ? current : load()
  if (current.key !== key) update(visible)
  useEffect(() => {
    if (signal.aborted || key !== current.key) return
    const safe = decode(current.data)
    cache.current.set(key, safe)
    writeTab(key, safe)
  }, [key, current, signal, decode])
  return [
    visible.data,
    (next) =>
      update((old) =>
        old.key !== key || signal.aborted
          ? old
          : { key, data: typeof next === 'function' ? (next as (o: T) => T)(old.data) : next },
      ),
  ]
}
