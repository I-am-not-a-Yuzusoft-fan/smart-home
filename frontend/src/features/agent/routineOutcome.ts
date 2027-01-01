import { minuteText, onText, type Routine, type Dashboard, type DeviceSetting, type RetryRef } from './client'
import { homeTime } from './intent'

export function problemText(r: Routine) {
  const at = r.block?.until
  switch (r.block?.code) {
    case 'manual_yield': {
      const until =
        at && Number.isFinite(Date.parse(at)) ? minuteText(homeTime({ zone: r.zone, now: at }).minute) : undefined
      return (
        '你刚手动操作过这台设备。定时控制优先保留你的选择，这一步已让位，没有下发指令' +
        (until ? '。当时的手动保护预计到 ' + until : '')
      )
    }
    case 'manual_protected':
      return '当时有手动接管，无法确认是你本人的操作。这一步已让位，不能代为覆盖'
    case 'protected':
      return '设备当时处于占用保护中，请在设备详情核对保护时间'
    case 'reading':
      return '设备读数缺失或已超时，未发送指令。请先同步设备状态'
    case 'authorization':
      return '当时未通过授权或设备身份核对，请检查任务权限和设备绑定'
    case 'unverified':
      return '没有收到可核实的执行结果。请先查看设备状态和操作记录，避免重复操作'
    case 'unavailable':
      return '当时无法连接设备，请检查设备是否在线'
    case 'conflict':
      return '设备状态、占用或安全条件发生冲突，请核对设备详情及操作记录'
    default:
      return '执行受阻，回执没有记录具体原因。请核对操作记录、设备状态和权限'
  }
}

export function blockedSummary(r: Routine, direct = false) {
  const step = r.completed
  const action = r.actions[step],
    target = r.targets[step]
  if (!action || !target || action.minute !== r.lastSlot) return '执行受阻，步骤信息不完整，请核对操作记录'
  const device = [target.room, target.name].filter(Boolean).join(' · ')
  const label = direct
    ? '这一步'
    : '第 ' + (step + 1) + ' 步（' + minuteText(action.minute) + ' ' + onText(action.on) + device + '）'
  return label + '受阻。' + problemText(r) + (step + 1 < r.actions.length ? '。本次后续步骤已中止' : '')
}

// A card is an invitation to review. Only the server can issue a one-shot
// approval, checking the current guard, original target and current actor.
export function recoveryFor(r: Routine, data: Dashboard, access?: string) {
  const { tools } = data
  if (
    !tools.enabled ||
    !tools.dot ||
    !tools.control ||
    !tools.schedule ||
    !tools.inventory ||
    r.paused ||
    r.status !== 'blocked' ||
    r.block?.code !== 'manual_yield' ||
    !r.block.retryBefore ||
    !(Date.parse(data.now) < Date.parse(r.block.retryBefore)) ||
    r.zone !== data.zone ||
    ('access' in r && r.access !== access) ||
    !r.lastDate ||
    r.lastDate !== homeTime(data).date
  )
    return
  const step = r.completed,
    a = r.actions[step],
    target = r.targets[step]
  if (!target || !a || a.minute !== r.lastSlot || typeof a.on !== 'boolean') return
  const item = data.items.find((i) => i.id === a.itemId)
  if (
    !item ||
    !item.schedulable ||
    item.status !== 'normal' ||
    target.name !== item.name ||
    target.type !== item.typeKey ||
    target.room !== item.room
  )
    return
  const physical = target.type === 'mijia_desk_lamp'
  if (physical && !(r.physical && tools.physical && item.updated && typeof item.on === 'boolean')) return
  const position = target.type === 'smart_window' || target.type === 'curtain'
  if (!position && item.on === a.on) return
  const setting: DeviceSetting = position ? { capability: 'position', value: a.on ? 100 : 0 } : { on: a.on }
  const ref: RetryRef = { id: r.id, date: r.lastDate, step }
  const next = r.actions[step + 1]
  const after = !next
    ? '只补执行这一步。'
    : next.minute === a.minute
      ? '只补执行这一步。同一分钟的其余步骤和本次后续步骤不会补发。'
      : '本次只确认这一步。下一步原定 ' +
        minuteText(next.minute) +
        ' ' +
        onText(next.on) +
        (r.targets[step + 1]?.name ?? '设备') +
        '，届时仍会检查保护窗口，可能再次让位。'
  return {
    ref,
    key: [r.id, r.lastDate, step].join('/'),
    item,
    setting,
    physical,
    action: position ? (a.on ? '全开' : '全关') : onText(a.on),
    at: minuteText(a.minute),
    after,
    deadline: r.block.retryBefore,
    before: minuteText(homeTime({ zone: data.zone, now: r.block.retryBefore }).minute),
  }
}
