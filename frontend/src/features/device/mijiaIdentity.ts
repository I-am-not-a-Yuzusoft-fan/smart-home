import type { ItemType, MijiaCloudDevice } from '../../api/client.ts'

const sensors = new Map<string, 'floor' | 'wall'>([
  ['sensor_th', 'floor'],
  ['sensor_lux', 'floor'],
  ['sensor_pir', 'wall'],
  ['door_sensor', 'wall'],
] as const)

export function mijiaSensorBase(key: string) {
  if (!key?.startsWith('mijia_')) return
  const base = key.slice('mijia_'.length)
  if (sensors.has(base)) return base
}

export const isMijiaSensor = (key: string) => !!mijiaSensorBase(key)

export const MIJIA_LAMP = 'mijia_desk_lamp'
export const MIJIA_SCAN = 'mijia'

// Some older plans omit the driver. Match only registered result types, so
// ordinary simulator templates (including the base sensors) remain available.
export function requiresMijiaBinding(key: string): boolean {
  return key === MIJIA_SCAN || key === MIJIA_LAMP || isMijiaSensor(key)
}

// Identity associations get their own household type. The base catalogue is
// used for geometry and artwork only. Never copy its simulator or capabilities.
export function scannedSensorType(device?: MijiaCloudDevice, base?: ItemType): ItemType | undefined {
  const profile = device?.profile
  if (
    !device?.deviceId?.trim() ||
    !device.model?.trim() ||
    !base ||
    base.kind !== 'device' ||
    profile?.bindable !== true ||
    profile.bindingMode !== 'identity' ||
    profile.typeKey !== base.key
  )
    return
  const mount = sensors.get(base.key)
  if (!mount || profile.mount !== mount || profile.tabletop !== (mount === 'floor')) return
  return {
    ...base,
    key: 'mijia_' + base.key,
    name: '米家' + (profile.category?.trim() || base.name),
    mount,
    driver: undefined,
    capabilities: [],
    builtin: false,
  }
}
