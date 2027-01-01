// This index is bounded by a single tab, login, household and mode. Only index
// paired, display-safe summaries. Never search raw dashboard rows or infer
// permission, a device identity or an approval from a retrieved exchange.
const recall =
  /记不记得|还记得|记忆|忘了|你忘|说了|之前|前面|提过|说过|刚开始|最早|第一条|上次|回忆|刚才|刚刚|上文|方才|当时|那次|那条|上一个|上一个问题|刚说|上回|earlier|remember|previously/i
const meta =
  /记不记得|还记得|是否记得|你忘了|你没有记忆吗|记忆|刚才|刚刚|之前|前面|上文|方才|当时|那次|上次|那条|提过|说过|说了是|说了|刚说|上回|请帮我|一下|回忆|问题|为什么|怎么|earlier|remember|previously/gi
const first = /刚开始|最早|第一条|最开始/
export const maxHistoryTurns = 2048
export const maxTranscriptLines = 2 * maxHistoryTurns
const encoder = new TextEncoder()

export type DotLine = {
  sensitive?: boolean
  user?: boolean
  text: string
  privateRevision?: number
  waitingRoutineId?: string
  // Live UI provenance. dotText deliberately omits it on disk and replay.
  publication?: string
  clockAnswer?: boolean
}
export type DotTranscript = {
  publishedRoutineId?: string
  messages: DotLine[]
  history: string[]
  // Local indices only. A turn may have a private reply, several receipts,
  // or no shareable summary at all. Its position is not a message count.
  historyRows?: number[]
}

const receiptId = (id: unknown) =>
  typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id) ? id : undefined

const visible = (m?: DotLine) => !!m && typeof m.text === 'string' && m.privateRevision === undefined && !m.sensitive

function matchesPrompt(turn: string, line: DotLine) {
  if (!turn.startsWith('用户 ')) return true
  const prompt = '用户 ' + line.text
  return line.user && (turn.startsWith(prompt + '\n助手 ') || turn.startsWith(prompt + ' 助手 '))
}

// Older tabs stored just the approved summaries. Link those to the actual
// questions or receipts, newest first. Never rebuild a summary from a row.
function legacyRows(messages: DotLine[], history: string[]) {
  if (!history.length) return []
  const positions = new Map<string, number[]>()
  messages.forEach((m, row) => {
    if (!visible(m)) return
    const key = m.user ? '用户 ' + m.text : limit('确认结果 ' + m.text)
    const list = positions.get(key)
    if (list) list.push(row)
    else positions.set(key, [row])
  })
  const keys = history.map((t) => t.split(/[ \n]助手 /, 1)[0])
  // Repeated questions in old, already trimmed snapshots are ambiguous
  // when there are more summaries than questions. Do not guess the owner.
  const counts = new Map<string, number>()
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1)
  return keys.map((key) => {
    const list = positions.get(key)
    const count = counts.get(key) ?? 0
    if (!list || !count || list.length < count) return -1
    counts.set(key, count - 1)
    return list[list.length - count]
  })
}

export function appendDot(data: DotTranscript, line: DotLine): DotTranscript {
  const next = { ...data, messages: [...data.messages, line] }
  return next.messages.length > maxTranscriptLines ? trimDot(next, next.messages.length - maxTranscriptLines) : next
}

export function rememberDotTurn(data: DotTranscript, text: string): DotTranscript {
  let row = data.messages.length - 1
  while (row >= 0 && !data.messages[row].user) --row
  if (row < 0 || !visible(data.messages[row]) || !text.trim() || !matchesPrompt(text, data.messages[row])) return data
  const rows = data.historyRows ?? legacyRows(data.messages, data.history)
  return {
    ...data,
    history: rememberDot(data.history, text),
    historyRows: [...rows.slice(1 - maxHistoryTurns), row],
  }
}

// Apply a single cut to the transcript and its replay. Keep the original
// objects in the live window because a local receipt is scoped by identity.
export function trimDot(data: DotTranscript, start: number): DotTranscript {
  const rows = data.historyRows ?? legacyRows(data.messages, data.history)
  const history: string[] = []
  const historyRows: number[] = []
  rows.forEach((row, i) => {
    if (row >= start && visible(data.messages[row])) {
      history.push(data.history[i])
      historyRows.push(row - start)
    }
  })
  return { ...data, messages: data.messages.slice(start), history, historyRows }
}

export function dotText(value: unknown): DotTranscript {
  const data = value as Partial<DotTranscript> | null
  const raw = Array.isArray(data?.messages) ? data.messages.slice(-maxTranscriptLines) : []
  const first = (data?.messages?.length ?? 0) - raw.length
  const retained = new Map<number, number>()
  // Resolve adjacency before filtering. Removing a private turn must never
  // make an earlier clarification the current target for a bare time.
  const messages = raw.flatMap((m, i) => {
    if (!visible(m)) return []
    retained.set(first + i, retained.size)
    const previous = raw[i - 1]
    const current = i === raw.length - 1 && !m.user && visible(previous) && previous.user === true
    return [
      {
        text: historicalText(m.text.slice(0, 4000)),
        user: m.user === true,
        waitingRoutineId: current ? receiptId(m.waitingRoutineId) : undefined,
      },
    ]
  })
  const turns = decodeDotHistory(data?.history)
  let rows: number[]
  if (!Array.isArray(data?.historyRows)) rows = legacyRows(messages, turns)
  else if (data.historyRows.length !== turns.length || data.history?.length !== turns.length) rows = []
  else
    rows = data.historyRows.map((row, i) => {
      const index = retained.get(row)
      return index !== undefined && matchesPrompt(turns[i], messages[index]) ? index : -1
    })
  const chat = { messages, history: turns, historyRows: rows, publishedRoutineId: receiptId(data?.publishedRoutineId) }
  return rows.length === turns.length && !rows.includes(-1) ? chat : trimDot(chat, 0)
}

// Mirror the Go JSON representation, including its HTML escaping. Count
// bytes and per-message overhead locally. No transcript goes to a tokenizer.
export function historyCost(turn: unknown) {
  const encoded = JSON.stringify(turn).replace(/[<>&\u2028\u2029]/g, '\\u0000')
  return encoder.encode(encoded).length + 33
}

// Protect accidentally pasted secrets during replay and provider changes.
// Do not change the user's on-screen words or the current, explicitly sent prompt.
const credential = /\b(?:sk-[a-z0-9_-]{15,}|AIza[a-z0-9_-]{30,}|Bearer\s+[a-z0-9._-]{16,})\b/gi
const credentialValue =
  /(?:\b(?:api[_ -]?key|token|password|pin)\b|口令|密码|密钥|秘钥|验证码|动态码)\s*(?:[:=：]|就是|是|为|设成|改为|改成|设为|\bis\b)\s*["'「“]?(?!(?:多少|什么|啥)[？?。]?(?:\s|$))[^\s，。、"’'”」]+["'」”]?/gi
export function historicalText(text: string) {
  return text.replace(credentialValue, '[凭据已省略]').replace(credential, '[凭据已省略]')
}

// Overlapping bigrams avoid cutting e.g. “的参数无效” into “的参/数无”.
// A clock is a single term so 10:23 never stands in for 23:10.
function tokenize(text: string) {
  const terms: string[] = []
  for (const word of text
    .normalize('NFKC')
    .toLowerCase()
    .match(/\d{1,2}:\d{2}|[a-z0-9]+|[\p{Script=Han}]+/gu) ?? []) {
    if (/^[a-z0-9]/.test(word)) terms.push(word)
    else {
      const chars = Array.from(word)
      for (let i = 1; i < chars.length; i++) terms.push(chars[i - 1] + chars[i])
    }
  }
  return terms
}

// Rank only after exceeding the selected provider's context budget.
function bestMatch<T>(entries: T[], prompt: string, describe: (entry: T) => string) {
  if (first.test(prompt)) return 0
  const query = new Set(tokenize(prompt.replace(meta, ' ')).slice(0, 128))
  if (!query.size || (!recall.test(prompt) && query.size < 3)) return -1
  return rankedMatches(entries, query, describe)[0]?.index ?? -1
}

// The caller chooses the collection and must filter it *before* ranking.
// Never merge session turns with persisted notes or treat hits as commands.
export function searchNotes<T>(entries: T[], prompt: string, describe: (entry: T) => string) {
  return rankedMatches(entries, new Set(tokenize(prompt).slice(0, 128)), describe)
}

function rankedMatches<T>(entries: T[], query: Set<string>, describe: (entry: T) => string) {
  const df = new Map<string, number>()
  const docs = entries.map((entry) => {
    const terms = tokenize(describe(entry))
    const tf = new Map<string, number>()
    for (const term of terms) {
      if (query.has(term)) tf.set(term, (tf.get(term) ?? 0) + 1)
    }
    for (const term of tf.keys()) df.set(term, (df.get(term) ?? 0) + 1)
    return { length: terms.length, tf }
  })
  const average = docs.reduce((sum, doc) => sum + doc.length, 0) / docs.length || 1
  return docs
    .map(({ length, tf }, index) => {
      let score = 0
      for (const [term, count] of tf) {
        const frequency = df.get(term) ?? 0
        const idf = Math.log1p((docs.length - frequency + 0.5) / (frequency + 0.5))
        score += (idf * count * 2.2) / (count + 1.2 * (0.25 + (0.75 * length) / average))
      }
      return { index, score, hits: tf.size }
    })
    .filter((m) => m.score > 0)
    .sort((a, b) => b.score - a.score || b.index - a.index)
}

// Keep whole turns and their chronological order. If there is room, send
// the full safe session. On overflow reserve the latest turns and one
// particularly relevant earlier exchange, then fill with a continuous suffix.
export function relevantTurns<T>(
  history: T[],
  prompt: string,
  describe: (entry: T) => string,
  historyBytes = 32 * 1024,
) {
  const entries = history.slice(-maxHistoryTurns)
  const costs = entries.map(historyCost)
  let left = historyBytes - 2
  let start = entries.length
  while (start > 0 && costs[start - 1] <= left) left -= costs[--start]
  if (!start || start === entries.length || !prompt) return entries.slice(start)
  const best = bestMatch(entries, prompt, describe)
  if (best < 0 || best >= start) return entries.slice(start)
  const original = start
  while (costs[best] > left && start < entries.length - 2) left += costs[start++]
  return costs[best] <= left ? [entries[best], ...entries.slice(start)] : entries.slice(original)
}

function limit(value: string) {
  const clipped = value.length <= 1600 ? value : Array.from(value.slice(0, 3200)).slice(0, 1600).join('')
  return clipped.replace(/[\uD800-\uDBFF]$/, '')
}
export function decodeDotHistory(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .slice(-maxHistoryTurns)
    .flatMap((t) => (typeof t === 'string' && t.trim() ? [limit(historicalText(t))] : []))
}
export function rememberDot(history: string[], next: string) {
  return next.trim() ? [...history.slice(1 - maxHistoryTurns), limit(historicalText(next))] : history
}
export function dotTurns(history: string[], prompt: string, historyBytes?: number) {
  return relevantTurns(history.map(historicalText), prompt, (t) => t, historyBytes)
}
