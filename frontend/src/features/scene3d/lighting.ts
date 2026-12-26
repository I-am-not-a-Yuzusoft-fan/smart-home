import { Color } from 'three'
import type { Item, Room } from '../../api/client.ts'
import { pointInPolygon } from '../plan/geometry.ts'
import { colorTempToHex } from './geometry3d.ts'

export type LightMode = 'auto' | 'day' | 'night'

// 使用浏览器当地时间，晨昏各两小时平滑过渡。
export function daylightAt(now: Date, mode: LightMode): number {
  if (mode !== 'auto') return mode === 'day' ? 1 : 0
  const hour = now.getHours() + now.getMinutes() / 60 + now.getSeconds() / 3600
  const t = Math.max(0, Math.min(1, (hour - 5.5) / 2, (19.5 - hour) / 2))
  return t * t * (3 - 2 * t)
}

type LampState = {
  item: Pick<Item, 'x' | 'y' | 'typeKey' | 'roomHash'>
  vals: Record<string, unknown>
  isOn: boolean
}

const lamps = new Set(['desk_lamp', 'mijia_desk_lamp', 'homekit_desk_lamp', 'lamp'])

export function lampLevel(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(1, value / 100)) : 0.65
}

// 将台灯反射光限制在所属房间，多个光源按线性颜色叠加并限制峰值。
export function roomLight(rooms: Pick<Room, 'hash' | 'ring'>[], devices: LampState[], daylight: number) {
  const result = new Map<string, Color>()
  for (const { item, vals, isOn } of devices) {
    if (!isOn || !lamps.has(item.typeKey)) continue
    const room = rooms.find((r) => r.hash === item.roomHash) ?? rooms.find((r) => pointInPolygon(item, r.ring))
    if (!room) continue
    const power = lampLevel(vals.brightness)
    const color = new Color(colorTempToHex(typeof vals.color_temp === 'number' ? vals.color_temp : 4000))
    const total = result.get(room.hash) ?? new Color(0)
    total.add(color.multiplyScalar(power * (0.7 - daylight * 0.38)))
    result.set(room.hash, total)
  }
  for (const color of result.values()) {
    color.multiplyScalar(1 / Math.max(1, color.r, color.g, color.b))
  }
  return result
}
