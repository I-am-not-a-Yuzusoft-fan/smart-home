import type { Item, ItemType } from '../../api/client'
import { makeOBB2D, pointInOBB } from '../plan/collision'
import { isTable, isTableLamp, isTableObject } from '../plan/tabletop'
import { compact, matchingItems, mentionedRoomLabels, named, type Target } from './movement'

// The editor, correspondence rules and model all use the same stable object
// identity. Ordinal numbers live only for the duration of one model request.
export type SceneItem = Target & {
  rotation: number
  supportedBy?: string
  x?: number
  y?: number
}
export type Scene = { items: SceneItem[]; rooms: { hash: string; name?: string }[]; selectedId?: string }

export function supportGraph(items: Item[], types: Map<string, ItemType>) {
  const surfaces = items.flatMap((item) => {
    const t = types.get(item.typeKey)
    if (!isTable(item.typeKey) || !t || t.mount !== 'floor' || !t.defaultWidth || !t.defaultDepth) return []
    return [{ id: item.id, box: makeOBB2D(item.x, item.y, t.defaultWidth, t.defaultDepth, item.rotation) }]
  })
  const graph = new Map<string, string | null>()
  for (const item of items) {
    if (!isTableObject(item.typeKey) || types.get(item.typeKey)?.mount !== 'floor') continue
    const matches = surfaces.filter((base) => pointInOBB(item.x, item.y, base.box))
    // A corrupt imported plan may have overlapping tables. Never pick one
    // based on palette order or the most recently selected item.
    if (matches.length === 1) graph.set(item.id, matches[0].id)
    if (matches.length > 1) graph.set(item.id, null)
  }
  return graph
}

const desk = /书桌|写字台|办公桌/
const coffee = /茶几|咖啡桌|茶桌|矮桌/
const generic = /桌子|桌面|桌上|桌边|桌旁|桌左|桌右|这张桌|那张桌/
export const groundLevel = (s: string) => /地板|地面|地上|地砖|地毯|落地(?:摆放|放置|$)/.test(s)

export function roomsIn(scene: Scene, phrase: string) {
  const names = mentionedRoomLabels(
    phrase,
    scene.rooms.map((r) => r.name),
    scene.items.map((i) => i.name),
  )
  return scene.rooms.filter((r) => r.name && names.includes(compact(r.name)))
}

export function inNamedRoom<T extends Target>(scene: Scene, phrase: string, candidates: T[]) {
  const rooms = roomsIn(scene, phrase).map((r) => r.name)
  if (!rooms.length) return candidates
  return candidates.filter((i) => i.room && rooms.includes(i.room))
}

// A generic class and an inventory name carry different information.
// Resolve a lamp family against the source room before accepting an index
// from the model. A destination room must not narrow this set.
export function sourceLamps(scene: Scene, phrase: string) {
  if (!/(?:台灯|桌灯|床头灯|米家那盏|小米那盏)/.test(phrase)) return
  const lamps = scene.items.filter((i) => lampMatches(i.typeKey, phrase))
  // Resolve distinctive names before scoping. An empty intersection means
  // the named device isn't in that room. “台灯” by itself denotes a class.
  const byName = named(phrase, lamps).filter((i) => !/^(?:台灯|桌灯|床头灯|智能台灯)$/.test(compact(i.name)))
  return inNamedRoom(scene, phrase, byName.length ? byName : lamps)
}

function lampMatches(typeKey: string, phrase: string) {
  if (/米家|小米|mijia/.test(phrase)) return typeKey === 'mijia_desk_lamp'
  if (/苹果|homekit/.test(phrase)) return typeKey === 'homekit_desk_lamp'
  if (/床头/.test(phrase)) return typeKey === 'lamp'
  if (/模拟|普通|仿真/.test(phrase)) return typeKey === 'desk_lamp'
  return isTableLamp(typeKey)
}

function tablesIn(scene: Scene, phrase: string) {
  const tables = scene.items.filter((i) => isTable(i.typeKey))
  const byName = named(phrase, tables)
  const subset = byName.length
    ? tables.filter((t) => byName.some((i) => i.id === t.id))
    : desk.test(phrase)
      ? tables.filter((t) => t.typeKey === 'desk')
      : coffee.test(phrase)
        ? tables.filter((t) => t.typeKey === 'table')
        : generic.test(phrase)
          ? tables
          : []
  return inNamedRoom(scene, phrase, subset)
}

// Resolve a noun phrase by intersecting its class, room and support. In
// “书桌上的台灯”, the desk is a constraint on a lamp, never the subject.
// If the relation cannot be verified, no static selection may replace it.
export function surfaceSubject(scene: Scene, source: string) {
  for (const m of source.matchAll(/上(?:边|面|头)?|(?<=桌)面/g)) {
    const end = m.index + m[0].length
    const base = source.slice(0, end),
      label = source.slice(end).replace(/^的/, '')
    if (
      !label ||
      (!/(桌|茶几|写字台)/.test(base) && !scene.items.some((t) => isTable(t.typeKey) && base.includes(compact(t.name))))
    )
      continue
    const tables = tablesIn(scene, base)
    const objects = scene.items.filter((t) => isTableObject(t.typeKey))
    const lamp = /灯|盏|mijia|homekit/.test(label)
    const sensor = /传感|温度|温湿|湿度|照度|光照/.test(label)
    const supported = objects.filter((i) => {
      if (!tables.some((t) => i.supportedBy === t.id)) return false
      if (lamp) return lampMatches(i.typeKey, label)
      if (sensor)
        return /光照|照度/.test(label)
          ? i.typeKey === 'mijia_sensor_lux'
          : /温|湿/.test(label)
            ? i.typeKey === 'mijia_sensor_th'
            : !isTableLamp(i.typeKey)
      return true
    })
    // A short name such as 台灯 cannot override an explicit provider.
    // An exact nickname that is not on this table cannot silently switch
    // to a different device either.
    const eligible = lamp ? objects.filter((i) => lampMatches(i.typeKey, label)) : objects
    const exact = named(label, eligible)
    if (!lamp && !sensor && !exact.length && !/东西|物品|设备/.test(label)) continue
    const matches = exact.length ? supported.filter((i) => exact.some((o) => o.id === i.id)) : supported
    return { tables, matches, base, description: lamp ? '台灯' : sensor ? '传感器' : '物品' }
  }
}

export function namesTable(dest: string) {
  return desk.test(dest) || coffee.test(dest) || generic.test(dest)
}

export function landmarkItems(scene: Scene, dest: string, preferred?: string) {
  const matches = inNamedRoom(scene, dest, matchingItems(dest, scene.items))
  const tables = tablesIn(scene, dest)
  if (matches.length && !matches.every((i) => isTable(i.typeKey))) return matches
  if (/另一|另[一两]?张|其他|其余|别的|另外/.test(dest) && namesTable(dest)) {
    if (!preferred) return tables
    return tables.filter((t) => t.id !== preferred)
  }
  if (tables.length > 1 && preferred && !desk.test(dest) && !coffee.test(dest)) {
    const same = tables.find((i) => i.id === preferred)
    if (same) return [same]
  }
  if (matches.length && !tables.length && !scene.rooms.some((r) => r.name && dest.includes(compact(r.name))))
    return matches
  return tables
}
