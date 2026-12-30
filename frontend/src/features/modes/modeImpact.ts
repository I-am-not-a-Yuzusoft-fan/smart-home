import type { Item, ItemType, Mode, ModeNode } from '../../api/client.ts'
import { sensitive } from '../access/access.ts'
import { readingLabel } from '../control/live.ts'

export function isHouseholdDeparture(mode: Pick<Mode, 'name' | 'id'>) {
  return mode.id === '00000000-0000-4000-8000-000000000502' || mode.name.includes('离家')
}

type Impact = { description: string; conditional: boolean; blocked?: boolean; delay?: boolean }

/** 这份清单只展示可能影响。执行前后条件、保护和权限均由服务端判断。 */
export function impactOf(mode: Mode, items: Item[], types: Map<string, ItemType>) {
  const effects: Impact[] = []
  const byId = new Map(items.map((it) => [it.id, it]))
  const visit = (steps: ModeNode[], conditional: boolean) => {
    for (const step of steps) {
      if (step.enabled === false) continue
      if (step.type === 'choose') {
        visit(step.then ?? [], true)
        visit(step.else ?? [], true)
      } else if (step.type === 'delay') {
        effects.push({ conditional, description: `等待 ${(step.ms ?? 0) / 1000} 秒`, delay: true })
      } else {
        const device = byId.get(step.itemId ?? '')
        const cap = device && types.get(device.typeKey)?.capabilities.find((c) => c.key === step.capability)
        const name = device ? (device.roomName || '未分配房间') + ' · ' + device.name : '设备暂不可用'
        if (!device || !cap?.writable || sensitive(device)) {
          effects.push({ conditional, description: name + ' · 请核对设备与权限', blocked: true })
          continue
        }
        const next = step.valueFrom === 'comfort' ? '按执行时环境调节' : readingLabel(cap, step.value)
        effects.push({ conditional, description: name + ' · ' + cap.name + ' → ' + next })
      }
    }
  }
  visit(mode.definition.steps, !!mode.definition.guard)
  return effects
}
