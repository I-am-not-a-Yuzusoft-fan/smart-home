import type { DeviceBinding, Item, ItemType } from '../../api/client.ts'

/** 米家局域网驱动名：只有该驱动的类型需要型号/deviceId/IP 与连接测试。 */
export const MIJIA_DRIVER = 'mijia-lan'

export function isMijiaType(type?: ItemType): boolean {
  return type?.driver === MIJIA_DRIVER
}

/** 从 item.attrs.binding 取非敏感绑定；凭据永远不在 attrs 里。 */
export function mijiaBindingOf(item: Pick<Item, 'attrs'> | null | undefined): DeviceBinding {
  const raw = item?.attrs?.['binding']
  const binding = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const text = (key: string) => (typeof binding[key] === 'string' ? (binding[key] as string) : '')
  return { model: text('model'), deviceId: text('deviceId'), ip: text('ip') }
}

export function bindingComplete(binding: DeviceBinding): boolean {
  return (
    binding.model.trim() !== '' && binding.deviceId.trim() !== '' && binding.ip.trim() !== ''
  )
}

/**
 * 设备是否可控制：家具和模拟器不需要绑定；mijia-lan 必须有完整的
 * 型号/deviceId/IP。未接入的设备在列表、平面图与控制面板都不展示控制。
 */
export function deviceReady(item: Pick<Item, 'attrs'>, type?: ItemType): boolean {
  return !isMijiaType(type) || bindingComplete(mijiaBindingOf(item))
}
