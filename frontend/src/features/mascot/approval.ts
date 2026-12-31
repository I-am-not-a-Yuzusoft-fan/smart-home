import type { ButlerParseResult } from '../../api/client.ts'
import type { LiveState } from '../../store/liveState.ts'

type States = Record<string, LiveState>
export type ReviewedActions = ReturnType<typeof reviewActions>

// Only unresolved interactive choices expire on the next utterance. The
// presence of model metadata does not mean a reply was ever a proposal.
export function closePending<T extends { parseResult?: ButlerParseResult; cancelled?: boolean; executed?: boolean }>(
  messages: T[],
  outcome: string,
) {
  return messages.map((message) => {
    const plan = message.parseResult
    if (message.cancelled || message.executed || !plan) return message
    if (plan.status === 'confirm' || (plan.status === 'clarify' && plan.clarifyOptions?.length))
      return { ...message, cancelled: true, outcome }
    return message
  })
}

/** 任何普通发送、同名设备澄清和受限账号请求都使用应用内解析。 */
export function parsePermissions(
  allowed: boolean,
  question: string,
  approvedQuestion?: string,
  clarifyItemId?: string,
) {
  const external = allowed && !!question.trim() && question === approvedQuestion && clarifyItemId === undefined
  return { allowExternalLLM: external, forceFallback: !external }
}

export function reviewActions(plan: ButlerParseResult, states: States) {
  return (plan.actions ?? []).map(({ itemId, capabilityKey, value }) => {
    const key = itemId + ':' + capabilityKey
    const before = states[key]
    return { key, value, timestamp: before?.ts, previous: before?.value }
  })
}

/** 原样提交有签名的单次计划。目标、上下文或设备状态变化都要重新解析。 */
export function blockedReason(
  plan: ButlerParseResult,
  preview: ReviewedActions | undefined,
  states: States,
  connected: boolean,
  ageMs: number,
): string {
  if (plan.dangerousOperation) return '管家不执行清空操作。请联系管理员。'
  if (plan.status !== 'confirm' || !plan.confirmationToken || !plan.actions?.length || !preview) {
    return '缺少有效确认，请重新输入指令。'
  }
  if (!connected) return '等待同步，请重新核对设备后再试。'
  if (ageMs < 0 || ageMs >= 300_000) return '确认已过期，请重新输入指令。'
  const now = reviewActions(plan, states)
  if (
    now.length !== preview.length ||
    now.some((target, index) => {
      const past = preview[index]
      return (
        target.key !== past.key ||
        target.value !== past.value ||
        target.previous !== past.previous ||
        target.timestamp !== past.timestamp
      )
    })
  )
    return '状态或目标已变化，请重新输入指令。'
  return ''
}

export type TranscriptEntry = { id: string; text: string; role: 'assistant' | 'user'; createdAt: number }

/** 只持久化不能再执行的展示文字。 */
export function transcript(entries: TranscriptEntry[]) {
  return entries.slice(-20).map(({ id, role, text, createdAt }) => ({ id, role, text, createdAt }))
}

export function previousReading(value: unknown, unit?: string) {
  if (typeof value === 'boolean') return value ? '开启' : '关闭'
  if (typeof value === 'number') return String(value) + (unit || '')
  if (typeof value === 'string' && value && value !== 'unavailable') return value
  return '状态未知'
}
