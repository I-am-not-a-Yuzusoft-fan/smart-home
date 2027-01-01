import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { accessSignal } from '../../api/sessionBoundary.ts'
import { relevantTurns, maxHistoryTurns, maxTranscriptLines, historicalText, trimDot } from './threadRecall.ts'
import type { TranscriptEntry } from './approval.ts'

type Model = { provider: string; model: string; personal: boolean }
export function channelKey(scope: string, login: string, target?: Model) {
  return 'smarthome:butler-v4:' + JSON.stringify([scope, login, target ? 'api' : 'local'])
}

export type SessionLine = TranscriptEntry & { privateRevision?: number; outcome?: string; historyText?: string }
type Turn = { user: string; assistant: string }
const cap = (s: string) => s.slice(0, 4000).replace(/[\uD800-\uDBFF]$/, '')
export function visibleMessages<T>(messages: T[]): T[] {
  return messages.length > maxTranscriptLines ? messages.slice(-maxTranscriptLines) : messages
}

export function safeLines(value: unknown): SessionLine[] {
  if (!Array.isArray(value)) return []
  const lines: SessionLine[] = []
  for (const v of visibleMessages(value)) {
    if (!v || typeof v !== 'object') continue
    const { id, role, text, createdAt, privateRevision, outcome } = v
    if (privateRevision !== undefined) {
      if (role === 'assistant' && lines.at(-1)?.role === 'user') lines.pop()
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
    const message = role === 'assistant' && typeof v.historyText === 'string' ? v.historyText : text
    const suffix = role === 'assistant' && typeof outcome === 'string' && outcome ? '\n' + cap(outcome) : ''
    const summary = cap(message.slice(0, Math.max(0, 4000 - suffix.length))) + suffix
    lines.push({ id: id.slice(0, 100), role, text: cap(historicalText(summary)), createdAt })
  }
  return lines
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
export function contextTurns(entries: SessionLine[], prompt = '', historyBytes?: number): Turn[] {
  const safe = pairedTurns(entries)
  return relevantTurns(safe, prompt, (turn) => turn.user + '\n' + turn.assistant, historyBytes)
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
type Retention = 'saved' | 'recent' | 'memory'
export function retentionNotice(retention: Retention, messages: number, history: number) {
  if (retention === 'memory') return '浏览器无法保存对话，刷新后本页记录会丢失。'
  if (retention === 'recent') return '浏览器存储空间不足，刷新后只保留近期对话。'
  if (messages >= maxTranscriptLines) return '对话最多保留最近 ' + maxTranscriptLines + ' 条消息。'
  if (history >= maxHistoryTurns) return '全程 AI 最多参考最近 ' + maxHistoryTurns + ' 条可分享的记录。'
}

function shorter(value: unknown) {
  const tail = (items: unknown[]) => items.slice(Math.ceil(items.length / 2))
  if (Array.isArray(value)) return value.length > 2 ? tail(value) : undefined
  if (
    value &&
    typeof value === 'object' &&
    'messages' in value &&
    'history' in value &&
    Array.isArray(value.messages) &&
    Array.isArray(value.history) &&
    (value.messages.length > 2 || value.history.length > 1)
  ) {
    return trimDot({ ...value, messages: value.messages, history: value.history }, Math.ceil(value.messages.length / 2))
  }
}

// If a quota is exhausted, never leave an older conversation, focus or
// permission in place of what the user most recently saw. Keep full live
// state and persist the largest practical recent suffix.
export function writeTab(key: string, value: unknown): Retention {
  let next = value
  while (next !== undefined) {
    try {
      sessionStorage.setItem(key, JSON.stringify(next))
      return next === value ? 'saved' : 'recent'
    } catch {
      next = shorter(next)
    }
  }
  try {
    sessionStorage.removeItem(key)
  } catch {
    /* storage disabled */
  }
  return value === undefined ? 'saved' : 'memory'
}

// The active state changes synchronously with the route. A late callback from
// an older chat can never append to the new one, even if it resolves on switch.
export function useThread<T>(key: string, decode: (value: unknown) => T): [T, Dispatch<SetStateAction<T>>, Retention] {
  const [retention, storeStatus] = useState<Retention>('saved')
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
    storeStatus(writeTab(key, safe))
  }, [key, current, signal, decode])
  return [
    visible.data,
    (next) =>
      update((old) =>
        old.key !== key || signal.aborted
          ? old
          : { key, data: typeof next === 'function' ? (next as (o: T) => T)(old.data) : next },
      ),
    retention,
  ]
}
