import type { Item, ItemType, MijiaCloudDevice, MijiaCloudRegion, MijiaDeviceProfile } from '../../api/client.ts'
import { isTableLamp } from '../plan/tabletop.ts'
import { isMijiaType, mijiaBindingOf } from './binding.ts'
import { isMijiaSensor, MIJIA_LAMP } from './mijiaIdentity.ts'

export const MIJIA_UNAVAILABLE = '本次部署未启用米家连接。请由部署管理员检查米家传输模式。'

export const MIJIA_REGIONS: ReadonlyArray<{ value: MijiaCloudRegion; label: string }> = [
  { value: 'cn', label: '中国大陆 (cn)' },
  { value: 'sg', label: '新加坡 (sg)' },
  { value: 'us', label: '美国 (us)' },
  { value: 'de', label: '德国 (de)' },
  { value: 'ru', label: '俄罗斯 (ru)' },
]

export function profilePlacement(profile?: MijiaDeviceProfile): string {
  switch (profile?.mount) {
    case 'floor':
      return profile.tabletop ? '地面或桌面，可放在书桌或茶几上' : '地面摆放，避开门口通道'
    case 'wall':
      return profile.typeKey === 'door_sensor' ? '沿墙面定位到门框或窗框旁' : '沿墙面安装，避开门窗'
    case 'ceiling':
      return '吸顶安装，位于天花板'
    default:
      return '安装方式待核对'
  }
}

// Old scan results may carry isLight but lack a model profile. They remain
// visible for identification only. Binding is rechecked on the server.
export function compatibleMijiaType(device?: MijiaCloudDevice, type?: ItemType): type is ItemType {
  const p = device?.profile
  return !!(
    p?.bindable === true &&
    p.bindingMode === 'control' &&
    p.typeKey === MIJIA_LAMP &&
    device?.deviceId?.trim() &&
    device.model?.trim() &&
    type?.kind === 'device' &&
    isMijiaType(type) &&
    p.typeKey === type.key &&
    p.mount !== 'unknown' &&
    p.mount === type.mount &&
    p.tabletop === isTableLamp(type.key)
  )
}

/** A legacy simulator's free-form attributes do not reserve a Mi device. */
export function existingMijiaDevice(items: readonly Item[], device?: MijiaCloudDevice, requestedId?: string) {
  const id = device?.deviceId?.trim()
  if (!id) return
  return items.find(
    (item) =>
      item.id !== requestedId &&
      item.kind === 'device' &&
      (item.typeKey === MIJIA_LAMP || isMijiaSensor(item.typeKey)) &&
      mijiaBindingOf(item).deviceId === id,
  )
}

export function bindingTargets(
  items: readonly Item[],
  device?: MijiaCloudDevice,
  type?: ItemType,
  requestedId?: string,
) {
  if (!compatibleMijiaType(device, type)) return []
  return items.filter(
    (item) =>
      item.kind === 'device' &&
      item.typeKey === type.key &&
      (!requestedId || item.id === requestedId) &&
      ((item.attrs?.bound !== true && !Object.values(mijiaBindingOf(item)).some(Boolean)) ||
        (item.id === requestedId && mijiaBindingOf(item).deviceId === device?.deviceId)),
  )
}

export function validLanIp(ip: string) {
  const parts = ip.trim().split('.')
  if (parts.length !== 4 || parts.some((part) => !/^(0|[1-9]\d{0,2})$/.test(part) || +part > 255)) return false
  const [a, b] = parts.map(Number)
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)
}

/** 通用发现展示所有类别。既有灯具入口优先展示有适配驱动的型号。 */
export function filterMijiaDevices(
  devices: ReadonlyArray<MijiaCloudDevice>,
  showAll: boolean,
): { visible: MijiaCloudDevice[]; hiddenCount: number; fallbackAll: boolean } {
  if (showAll) {
    return { visible: [...devices], hiddenCount: 0, fallbackAll: false }
  }
  const candidates = devices.some((d) => d.profile)
    ? devices.filter((d) => d.profile?.bindable && d.profile.bindingMode === 'control')
    : devices.filter((d) => d.isLight && d.ip?.trim())
  if (candidates.length === 0) {
    return { visible: [...devices], hiddenCount: 0, fallbackAll: devices.length > 0 }
  }
  return {
    visible: candidates,
    hiddenCount: devices.length - candidates.length,
    fallbackAll: false,
  }
}
