import type { Item, ItemType, MijiaCloudDevice, MijiaPlacement, Plan } from '../../api/client.ts'
import { pointInPolygon, type Pt } from '../plan/geometry.ts'
import { makeOBB2D, pointInOBB } from '../plan/collision.ts'
import { isTable, isTableObject } from '../plan/tabletop.ts'
import { placementAt, type Placement } from '../plan/placement.ts'
import { compatibleMijiaType, validLanIp } from './mijiaQr.ts'
import { scannedSensorType } from './mijiaIdentity.ts'

export type MijiaDiscovery = {
  items: Item[]
  types: Map<string, ItemType>
  scale: number
  plan: Plan
  busy: boolean
  current: () => boolean
  reportInChat?: boolean
  point?: Pt
  itemId?: string
  typeKey?: string
  onComplete: (item: Item, online: boolean) => Promise<void>
}

export type MijiaDraft = { name: string; placement: Placement }

/** Describe the position in terms the user can recognise, before confirmation. */
export function describeMijiaPlacement(d: MijiaDiscovery, p: Placement) {
  if (p.blocked) return p.blocked.replace('（Alt 强制放置）', '')
  const room = d.plan.rooms.find((r) => pointInPolygon(p, r.ring))
  const support =
    isTableObject(p.type.key) &&
    d.items.find((i) => {
      if (!isTable(i.typeKey)) return false
      const t = d.types.get(i.typeKey)
      return !!t && pointInOBB(p.x, p.y, makeOBB2D(i.x, i.y, t.defaultWidth, t.defaultDepth, i.rotation))
    })
  return [
    '预定位置',
    room?.name,
    support ? '「' + support.name + '」桌面' : p.wallId ? '墙面' : '地面',
    '(' + Math.round(p.x) + ', ' + Math.round(p.y) + ') 厘米',
  ]
    .filter(Boolean)
    .join(' · ')
}

export function resolveScannedType(d: MijiaDiscovery, device?: MijiaCloudDevice) {
  const key = device?.profile?.typeKey
  if (!key) return
  const base = d.types.get(key)
  const lamp = compatibleMijiaType(device, base)
  const type = lamp ? base : scannedSensorType(device, base)
  if (!type || (d.typeKey && d.typeKey !== key && d.typeKey !== type.key)) return
  // A scanned sensor is an identity, never a converted simulator item.
  if (d.itemId && (!lamp || !d.items.some((i) => i.id === d.itemId && i.typeKey === type.key))) return
  return type
}

export function draftAtDrop(d: MijiaDiscovery, type: ItemType): MijiaDraft | undefined {
  if (!d.point || d.itemId) return
  return {
    name: type.name,
    placement: placementAt(type, d.point, d.scale, false, d.plan, d.items, d.types),
  }
}

export function buildMijiaPlacement(
  sessionId: string,
  device: MijiaCloudDevice,
  draft: MijiaDraft,
  ip: string,
): MijiaPlacement | undefined {
  const { name, placement: p } = draft
  const identity = device.profile?.bindingMode === 'identity'
  if (
    !device.profile?.bindable ||
    (!identity && !compatibleMijiaType(device, p.type)) ||
    !device.deviceId ||
    !sessionId ||
    !name.trim() ||
    [...name.trim()].length > 64 ||
    ![p.x, p.y].every((n) => Number.isFinite(n) && n >= 0 && n <= 5000) ||
    p.blocked ||
    p.type.key !== (identity ? 'mijia_' + device.profile.typeKey : device.profile.typeKey) ||
    p.type.mount !== device.profile.mount ||
    (!identity && !validLanIp(device.ip ?? '') && !validLanIp(ip))
  )
    return
  const common = {
    sessionId,
    deviceId: device.deviceId,
    name: name.trim(),
    x: p.x,
    y: p.y,
    ...(!identity && !validLanIp(device.ip ?? '') ? { ip: ip.trim() } : {}),
  }
  if (p.type.mount === 'wall') {
    if (!p.wallId || p.wallOffset == null || !Number.isFinite(p.wallOffset) || p.wallOffset < 0) return
    return { ...common, wallId: p.wallId, wallOffset: p.wallOffset }
  }
  if (p.wallId || !Number.isFinite(p.rotation)) return
  return { ...common, rotation: p.rotation }
}
