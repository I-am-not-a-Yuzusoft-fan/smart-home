import {
  ApiError, getMode, listItems, listItemStates, readSafety, sendItemCommand,
  type Item, type ItemType, type Mode, type ModeNode, type SessionUser,
} from '../../api/client.ts'
import { randomId } from '../../lib/randomId.ts'
import type { LiveState } from '../../store/liveState.ts'
import { canWrite } from '../access/access.ts'
import { STALE_WINDOW_MS } from '../control/live.ts'
import { withDeviceCommand } from '../control/pending.ts'
import { isHouseholdDeparture } from './modeImpact.ts'

type States = Record<string, LiveState>
type Types = Map<string, ItemType>
export type Presence = 'unknown' | 'others' | 'empty'
export type DepartureResult = { message: string; uncertain?: boolean }
export type Choice = { lamp: Item; timestamp: string; at: number }

const lamps = new Set(['ceiling_light', 'lamp', 'desk_lamp', 'light_strip'])

function simulatedLamp(item: Item, type?: ItemType) {
  return item.kind === 'device' && (item.status ?? 'normal') === 'normal' && !!item.roomHash && !!item.roomName &&
    type?.builtin && type.driver === 'simulator' && lamps.has(item.typeKey) &&
    !item.attrs?.bound && !item.attrs?.binding &&
    type.capabilities.some((cap) => cap.key === 'on' && cap.writable && cap.type === 'bool')
}

/** 不拆条件、延迟、依赖前一步成功或重复调节同一设备的步骤。 */
export function individualLamps(mode: Mode, items: Item[], types: Types) {
  if (!mode.enabled || !isHouseholdDeparture(mode) || mode.definition.guard) return []
  const counts = new Map<string, number>()
  const visit = (steps: ModeNode[]) => {
    for (const step of steps) {
      if (step.enabled === false) continue
      if (step.itemId) counts.set(step.itemId, (counts.get(step.itemId) ?? 0) + 1)
      if (step.type === 'choose') { visit(step.then ?? []); visit(step.else ?? []) }
    }
  }
  visit(mode.definition.steps)
  const result: Item[] = []
  for (const step of mode.definition.steps) {
    if (step.enabled === false) continue
    if (step.type !== 'action' || step.when || step.valueFrom) break
    const item = items.find((it) => it.id === step.itemId)
    if (step.capability === 'on' && step.value === false && item && counts.get(item.id) === 1 &&
        simulatedLamp(item, types.get(item.typeKey))) result.push(item)
    if (!(step.continueOnError ?? mode.definition.defaults?.continueOnError)) break
  }
  return result
}

/** 空数组仅表示没有近期“有人”提示，不能推断房间里无人。 */
export function occupiedRooms(items: Item[], states: States, now: number) {
  return items.filter((i) => {
    const state = states[i.id + ':occupied']
    const age = now - Date.parse(state?.ts)
    return state?.value === true && state.source !== 'timeout' && age >= 0 && age <= STALE_WINDOW_MS
  })
}

export function canRunWhole(presence: Presence, occupied: Item[], steps: { delay?: boolean; blocked?: boolean }[], checked: number[]) {
  return presence === 'empty' && !occupied.length && steps.some((s) => !s.delay) &&
    steps.every((step, index) => !step.blocked && (step.delay || checked.includes(index)))
}

export function lampIssue(item: Item, user: SessionUser, states: States, occupied: Item[], now: number, choice?: Choice) {
  if (user.policy?.restricted || !canWrite(user, item, 'on', now)) return '无权操作'
  if (occupied.some((s) => !s.roomHash || s.roomHash === item.roomHash)) return '有近期占用提示，保留照明'
  const live = states[item.id + ':on']
  if (!live || !Number.isFinite(Date.parse(live.ts)) || live.source === 'timeout' || typeof live.value !== 'boolean') return '开关状态未知'
  if (!live.value) return '已关闭'
  if (choice && (choice.timestamp !== live.ts || choice.lamp.roomHash !== item.roomHash ||
      choice.lamp.id !== item.id || choice.lamp.name !== item.name || choice.lamp.roomName !== item.roomName ||
      choice.lamp.typeKey !== item.typeKey || now < choice.at || now - choice.at >= 60_000)) {
    return '选择已过期或设备发生变化，请重新勾选'
  }
  return ''
}

const api = { getMode, listItems, readSafety, sendItemCommand }
type Approval = {
  user: SessionUser
  mode: Mode
  types: Types
  choice: Choice
  presence: Presence
  current: () => { states: States; connected: boolean }
}

/** 一次确认只发一个显式关灯命令。最后一次读取后仍由后端原子复核权限、归属、状态与保护。 */
export async function closeLamp(approval: Approval, service = api): Promise<DepartureResult> {
  const result = await withDeviceCommand(approval.choice.lamp.id, '离家关灯', () => confirmLamp(approval, service))
  return result ?? { message: '另有操作正在处理或待核对，未下发。请先查看设备详情。' }
}

async function confirmLamp({ user, mode, types, choice, presence, current }: Approval, service: typeof api): Promise<DepartureResult> {
  if (presence === 'unknown' || !current().connected || user.policy?.restricted) return { message: '尚未核对使用情况，不下发。' }
  const id = choice.lamp.id
  let issued = false
  try {
    const [fresh, items, safety] = await Promise.all([service.getMode(mode.id), service.listItems(), service.readSafety(id)])
    const { states, connected } = current()
    const now = Date.now()
    const lamp = individualLamps(fresh, items, types).find((item) => item.id === id)
    if (!connected || !lamp || fresh.id !== mode.id || !mode.updatedAt || fresh.updatedAt !== mode.updatedAt) {
      return { message: '连接、场景或设备有变化，未下发。请重新预览。' }
    }
    const issue = lampIssue(lamp, user, states, occupiedRooms(items, states, now), now, choice)
    if (issue) return { message: issue + '，未下发。' }
    if (safety.inProgress || safety.overheated || safety.lastResult === 'timeout' ||
        [...safety.holds, ...(safety.manualOverrides ?? [])].some((h) => h.capabilityKey === 'on' && !(Date.parse(h.until) <= now))) {
      return { message: '设备保护中、手动接管或状态待核实，未下发。请查看设备详情。' }
    }
    const input = {
      capabilityKey: 'on', value: false, requestId: randomId(),
      expectedUpdatedAt: choice.timestamp, departureRoomHash: lamp.roomHash,
    }
    issued = true
    const receipt = await service.sendItemCommand(id, input)
    if (receipt.status !== 'ok' || receipt.requestId !== input.requestId || receipt.value !== false) {
      return { uncertain: true, message: '回执不符，结果待核实。' }
    }
    return { message: '已收到关灯回执。' }
  } catch (error) {
    if (!issued) return { message: '未能核对最新状态，未下发。' }
    if (error instanceof ApiError && error.status < 500 && !['DEVICE_TIMEOUT', 'BAD_RESPONSE'].includes(error.code)) {
      return { message: '请求被拒绝。' + error.message }
    }
    return { uncertain: true, message: '关灯结果待核实。' }
  }
}

export async function readLamp(id: string, read = listItemStates): Promise<DepartureResult> {
  try {
    const state = (await read(id)).find((s) => s.itemId === id && s.capabilityKey === 'on')
    if (state && typeof state.value === 'boolean' && state.source !== 'timeout') {
      return { uncertain: true, message: '当前记录为' + (state.value ? '开启' : '关闭') + '，不能单凭回读判断上次指令是否成功。' }
    }
  } catch { /* 不自动重发 */ }
  return { uncertain: true, message: '仍无法核实。请等待同步，检查设备详情和操作日志。' }
}
