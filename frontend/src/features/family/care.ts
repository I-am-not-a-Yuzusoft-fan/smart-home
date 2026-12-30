import { readSafety, updateSafety, type Item, type ItemType, type ModeInput, type ModeNode, type SessionUser } from '../../api/client.ts'
import { canWrite, sensitive } from '../access/access.ts'
import { deviceReady } from '../device/binding.ts'

type Types = Map<string, ItemType>

export function roomTargets(user: SessionUser, items: Item[], types: Types, hash: string) {
  if (user.policy?.restricted || !hash) return []
  const now = Date.now()
  return items.filter((it) => it.kind === 'device' && it.roomHash === hash && !sensitive(it) && deviceReady(it, types.get(it.typeKey)))
    .map((item) => ({
      item, capabilities: (types.get(item.typeKey)?.capabilities ?? [])
        .filter((cap) => cap.writable && canWrite(user, item, cap.key, now)),
    })).filter((row) => row.capabilities.length)
}

/** 不覆盖他人保护。按设备读取、按功能写入，保留每台设备的成功和跳过结果。 */
export async function protectRoom(targets: ReturnType<typeof roomTargets>, minutes: number, signal: AbortSignal,
  read = readSafety, write = updateSafety) {
  const result: string[] = []
  for (const { item, capabilities } of targets) {
    if (signal.aborted) break
    const details: string[] = []
    try {
      const status = await read(item.id)
      for (const cap of capabilities) {
        if (signal.aborted) break
        const hold = status.holds?.find((h) => h.capabilityKey === cap.key && Date.parse(h.until) > Date.now())
        if (hold && (!hold.mine || Date.parse(hold.until) > Date.now() + minutes * 60_000)) {
          details.push(cap.name + (hold.mine ? '已保护更久' : '由他人保护'))
          continue
        }
        try {
          await write(item.id, { capabilityKey: cap.key, minutes })
          details.push(cap.name + '已保护')
        } catch (error) {
          details.push(cap.name + '待核对 · ' + (error instanceof Error ? error.message : '未确认'))
        }
      }
    } catch { details.push('未能读取已有保护，跳过') }
    if (signal.aborted) details.push('已停止后续设置')
    result.push(item.name + ' · ' + details.join('，'))
  }
  return result
}

function supports(type: ItemType, key: string, value: number) {
  const cap = type.capabilities.find((c) => c.key === key && c.type === 'number' && c.writable)
  if (!cap || cap.min == null || cap.max == null || value < cap.min || value > cap.max) return false
  return !cap.step || Number.isInteger((value - cap.min) / cap.step)
}

export function nightLight(item: Item, type?: ItemType) {
  return !!item.roomHash && item.kind === 'device' && type?.driver === 'simulator' &&
    ['ceiling_light', 'lamp', 'desk_lamp'].includes(item.typeKey) && supports(type, 'brightness', 8) &&
    type.capabilities.some((c) => c.writable && c.key === 'on' && c.type === 'bool')
}

/** 保存为可编辑场景，使用统一场景执行器，页面关闭也不会发起自动熄灯。 */
export function nightRoute(name: string, lamps: Item[], types: Types): ModeInput {
  if (!name.trim() || lamps.length === 0 || new Set(lamps.map((lamp) => lamp.id)).size !== lamps.length) throw new Error('请核对路线。')
  const steps: ModeNode[] = []
  for (const [index, item] of lamps.entries()) {
    const type = types.get(item.typeKey)
    if (!type || !nightLight(item, type)) throw new Error('该灯不支持低亮启动，请重新选择。')
    const alias = (item.roomName || '房间') + ' · ' + item.name
    const make = (capability: string, value: number | boolean, text: string): ModeNode => ({
      type: 'action', nodeId: 'light_' + index + '_' + capability, alias: alias + ' · ' + text,
      itemId: item.id, capability, value, continueOnError: false,
    })
    const then = [make('brightness', 8, '调至 8%')]
    if (supports(type, 'color_temp', 2700)) then.push(make('color_temp', 2700, '暖光 2700 K'))
    then.push(make('on', true, '开启'))
    if (index > 0) steps.push({ type: 'delay', nodeId: 'wait_' + index, ms: 1000, alias: '等待 1 秒' })
    steps.push({
      type: 'choose', nodeId: 'night_' + index, alias: alias + ' · 仅关灯时点亮',
      when: { all: [{ itemId: item.id, capability: 'on', op: '==', value: false }] }, then,
    })
  }
  return { name: name.trim(), runMode: 'single', enabled: true, definition: { version: 1, steps } }
}
