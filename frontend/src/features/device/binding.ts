import type { DeviceBinding, Item, ItemType } from '../../api/client.ts'

/** 米家局域网驱动名：只有该驱动的类型需要型号/deviceId/IP 与连接测试。 */
export const MIJIA_DRIVER = 'mijia-lan'

/** HomeKit 驱动名：需要配对 + IP/配件标识，设置码只在配对时一次性使用。 */
export const HOMEKIT_DRIVER = 'homekit-lan'

export type HomekitBinding = {
  accessoryId: string
  name: string
  ip: string
  paired?: boolean
}

export function isMijiaType(type?: ItemType): boolean {
  return type?.driver === MIJIA_DRIVER
}

export function isHomekitType(type?: ItemType): boolean {
  return type?.driver === HOMEKIT_DRIVER
}

/** 从 item.attrs.binding 取米家非敏感绑定；凭据永远不在 attrs 里。 */
export function mijiaBindingOf(item: Pick<Item, 'attrs'> | null | undefined): DeviceBinding {
  const raw = item?.attrs?.['binding']
  const binding = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const text = (key: string) => (typeof binding[key] === 'string' ? (binding[key] as string) : '')
  return { model: text('model'), deviceId: text('deviceId'), ip: text('ip') }
}

/** 从 item.attrs.binding 取 HomeKit 非敏感绑定；设置码/配对密钥不在 attrs 里。 */
export function homekitBindingOf(item: Pick<Item, 'attrs'> | null | undefined): HomekitBinding {
  const raw = item?.attrs?.['binding']
  const binding = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const text = (key: string) => (typeof binding[key] === 'string' ? (binding[key] as string) : '')
  return {
    accessoryId: text('accessoryId'),
    name: text('name'),
    ip: text('ip'),
    paired: binding.paired === true,
  }
}

export function bindingComplete(binding: DeviceBinding): boolean {
  return (
    binding.model.trim() !== '' && binding.deviceId.trim() !== '' && binding.ip.trim() !== ''
  )
}

/** Restricted members receive a boolean in place of the private binding. */
export function mijiaReady(item: Pick<Item, 'attrs'>): boolean {
  return typeof item.attrs?.bound === 'boolean' ? item.attrs.bound : bindingComplete(mijiaBindingOf(item))
}

export function homekitBindingComplete(binding: HomekitBinding): boolean {
  // IP 是发现/连接的主键；paired 由接入向导在配对+测试成功后写入。
  // accessoryId/name 用于同网段多配件时精确匹配。
  return binding.ip.trim() !== '' && binding.paired === true
}

/**
 * 设备是否可控制：家具和模拟器不需要绑定；网络驱动必须有完整绑定。
 * 未接入的设备在列表、平面图与控制面板都不展示控制。
 */
export function deviceReady(item: Pick<Item, 'attrs'>, type?: ItemType): boolean {
  // 受限成员不接收 IP 与设备标识，仅使用服务端给出的绑定状态。
  if (isMijiaType(type)) return mijiaReady(item)
  if (isHomekitType(type)) {
    return typeof item.attrs?.bound === 'boolean' ? item.attrs.bound : homekitBindingComplete(homekitBindingOf(item))
  }
  return true
}
