import type { AccessPolicy, DeviceGrant, Item, SessionUser } from '../../api/client.ts'

const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/

const clocks = new Map<string, Intl.DateTimeFormat>()
export function homeTime(at: number, timeZone = 'Asia/Shanghai'): string {
  let clock = clocks.get(timeZone)
  if (!clock) {
    clock = new Intl.DateTimeFormat('en-GB', { timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' })
    clocks.set(timeZone, clock)
  }
  return clock.format(at)
}

export function inWindow(now: number, timeZone: string | undefined, start: string, end: string): boolean {
  if (!timePattern.test(start) || !timePattern.test(end) || start === end) return false
  try {
    const hhmm = homeTime(now, timeZone)
    return start < end ? (hhmm >= start && hhmm < end) : (hhmm >= start || hhmm < end)
  } catch {
    return false
  }
}

export function describeWindow(grant: DeviceGrant): string {
  return grant.start && grant.end ? `${grant.start} 至${grant.end < grant.start ? '次日' : ''} ${grant.end}` : '全天'
}

export function sensitive(item: Item): boolean {
  return item.typeKey === 'smart_lock' || item.typeKey === 'smart_plug'
}

/** 仅用于让当前界面与家中规则一致。后端每次执行仍需独立检查实际发起人。 */
export function canWrite(user: SessionUser, item: Item, key: string, now: number): boolean {
  if (!user.householdId || item.kind !== 'device') return false
  if (user.role === 'admin') return true
  if (!item.roomHash || sensitive(item)) return false
  const policy = user.policy
  if (policy?.expiresAt && !(Date.parse(policy.expiresAt) > now)) return false
  if (!policy?.restricted) return true
  const grant = policy.grants?.find((candidate) => candidate.itemId === item.id)
  if (!grant?.control || grant.roomHash !== item.roomHash) return false
  if (grant.capabilities?.length && !grant.capabilities.includes(key)) return false
  const { start, end } = grant
  if (!start && !end) return true
  return !!start && !!end && inWindow(now, user.timeZone, start, end)
}

export function restrictToRoom(prior: DeviceGrant[], items: Item[], hash: string, checked: boolean) {
  const roomItems = items.filter((i) => hash && i.kind === 'device' && i.roomHash === hash)
  const existing = new Set(prior.map((g) => g.itemId))
  if (!checked) return prior.filter((g) => !roomItems.some((i) => i.id === g.itemId))
  const added = roomItems.filter((i) => !existing.has(i.id)).map((i) => ({ itemId: i.id, roomHash: hash, control: false }))
  return [...prior, ...added]
}

export function makePolicy(policy: AccessPolicy, visitor: boolean, now: number): AccessPolicy {
  const { restricted, expiresAt } = policy
  if (!restricted && visitor) throw new Error('临时访客只允许使用指定设备。')
  if (visitor && !expiresAt) throw new Error('请选择访客到期时间。')
  if (expiresAt) {
    const ttl = Date.parse(expiresAt) - now
    if (!(ttl > 0)) throw new Error('到期时间必须晚于当前时间。')
    if (visitor && ttl > 30 * 86400000) throw new Error('访客授权最长 30 天。')
  }
  if (!restricted) return { restricted: false, grants: [] }
  const grants = policy.grants ?? []
  if (visitor && !grants.length) throw new Error('请至少选择一台设备。')
  for (const { start, end, roomHash } of grants) {
    if (!roomHash) throw new Error('未分配房间的设备暂不能授权。')
    if ((start || end) && (!start || !end || !timePattern.test(start) || !timePattern.test(end) || start === end)) {
      throw new Error('请补全控制时段，起止时间不能相同。')
    }
  }
  return { restricted, expiresAt, grants }
}
