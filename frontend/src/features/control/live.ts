import type { Capability, ItemType } from '../../api/client.ts'
import type { LiveState } from '../../store/liveState.ts'

/** 只读传感器的过期窗口（毫秒）：超过此时长未更新则标为不可用，绝不展示过期读数。 */
export const STALE_WINDOW_MS = 60_000

type Reading = { value: unknown; ts?: string }
export type ControlDraft = { base: Reading; value: unknown }

/** 连调只改目标。即使值相同，其他人更新过的版本也应由用户重新确认。 */
export function editControlDraft(previous: ControlDraft | undefined, value: unknown, reading: Reading): ControlDraft {
  return { base: previous?.base ?? reading, value }
}

export function draftNeedsReview(draft: ControlDraft, reading: Reading) {
  return draft.base.ts !== reading.ts || draft.base.value !== reading.value
}

const optionLabel = (capability: Capability, value: unknown): string => {
  if (!capability.options) return String(value)
  return capability.options.find((option) => option.value === value)?.label ?? String(value)
}

export function hasReading(cap: Capability, value: unknown): boolean {
  if (value == null || value === 'unavailable') return false
  if (cap.type === 'number') return typeof value === 'number' && Number.isFinite(value)
  if (cap.type === 'bool') return typeof value === 'boolean'
  return typeof value === 'string'
}

export function readingLabel(cap: Capability, value: unknown) {
  if (!hasReading(cap, value)) return '状态未知'
  if (cap.key === 'locked') return value ? '已上锁' : '未上锁'
  if (cap.key === 'occupied') return value ? '有人' : '无人'
  if (cap.type === 'bool') return value ? '开启' : '关闭'
  if (cap.type === 'enum') return optionLabel(cap, value)
  return `${value}${cap.unit ?? ''}`
}

/** 只有只读能力（传感器）有过期语义；可写设备长时间未操作仍保留当前状态。 */
export function isCapabilityStale(
  capability: Pick<Capability, 'writable'>,
  updatedAt: string | undefined,
  nowMs = Date.now(),
): boolean {
  if (capability.writable) return false
  if (!updatedAt) return true
  const parsed = Date.parse(updatedAt)
  return !Number.isFinite(parsed) || nowMs - parsed > STALE_WINDOW_MS
}

/**
 * 控制面板的显示值合并：推送值覆盖首次拉取的快照，用户尚未下发的本地编辑草稿优先级最高，
 * 避免 WebSocket 连上后用户改不动表单或点下发时发出旧值。
 */
export function mergeControlValues(
  fetched: Record<string, unknown>,
  live: Record<string, unknown>,
  draft: Record<string, unknown>,
): Record<string, unknown> {
  return { ...fetched, ...live, ...draft }
}

/**
 * 设备当前状态的一句话摘要，画布标签、物品列表、属性面板三处共用同一个函数，
 * 保证「三处显示同一个值」不是三份各写各的格式化逻辑。
 */
function summaryReading(type: ItemType | undefined, values: Record<string, unknown>): { label: string; key?: string } {
  if (!type) return { label: '' }
  for (const key of ['locked', 'on', 'power', 'mode', 'position', 'temperature', 'occupied']) {
    const cap = type.capabilities.find((c) => c.key === key)
    if (!cap) continue
    const value = values[key]
    if (key === 'on' || key === 'power') {
      return typeof value === 'boolean' ? { key, label: value ? '开' : '关' } : { label: '状态未知' }
    }
    if (hasReading(cap, value)) return { key, label: readingLabel(cap, value) }
    if (key === 'locked') return { label: '状态未知' }
  }
  const first = type.capabilities.find((c) => hasReading(c, values[c.key]))
  if (first) return { key: first.key, label: `${first.name} ${readingLabel(first, values[first.key])}` }
  if (!type.capabilities.length) return { label: '' }
  return { label: type.capabilities.every((c) => !c.writable) ? '不可用' : '状态未知' }
}

export function stateSummary(type: ItemType | undefined, values: Record<string, unknown>) {
  return summaryReading(type, values).label
}

/** 时间来自摘要所展示的功能，不能用更新较晚的亮度时间代替开关时间。 */
export function stampedSummary(type: ItemType | undefined, values: Record<string, unknown>,
  timestamp: (key: string) => string | undefined, nowMs: number) {
  const { label, key } = summaryReading(type, values)
  const date = new Date(key ? timestamp(key) ?? '' : '')
  if (!Number.isFinite(date.getTime())) return { label, time: '' }
  const two = (value: number) => String(value).padStart(2, '0')
  const hm = two(date.getHours()) + ':' + two(date.getMinutes())
  const today = new Date(nowMs)
  const time = today.toDateString() === date.toDateString()
    ? hm + ':' + two(date.getSeconds())
    : (today.getFullYear() !== date.getFullYear() ? date.getFullYear() + '-' : '') +
      two(date.getMonth() + 1) + '-' + two(date.getDate()) + ' ' + hm
  return { label, time }
}

/** 从实时 store 里挑出某件物品的全部有效能力值（过期的只读传感器读数不返回）。 */
export function liveValuesFor(
  states: Record<string, LiveState>,
  itemId: string,
  type: ItemType | undefined,
  nowMs = Date.now(),
): Record<string, unknown> {
  const values: Record<string, unknown> = {}
  for (const capability of type?.capabilities ?? []) {
    const state = states[`${itemId}:${capability.key}`]
    if (!state || state.source === 'timeout' || !hasReading(capability, state.value)) continue
    if (isCapabilityStale(capability, state.ts, nowMs)) continue
    values[capability.key] = state.value
  }
  return values
}
