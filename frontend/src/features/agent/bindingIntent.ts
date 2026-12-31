import type { Item } from '../../api/client'
import { bindingComplete, mijiaBindingOf } from '../device/binding'
import type { CanvasEdit } from './editorActions'
import { isMijiaSensor as isIdentity } from '../device/mijiaIdentity'
export { isIdentity }
import { compact, editInstruction, isMovement, named } from './movement'

export type ScanRequest = { title: string; itemId?: string; typeKey?: string }
const lamp = 'mijia_desk_lamp'
const models: [RegExp, string][] = [
  [/温湿度|温度计|湿度计/, 'sensor_th'],
  [/照度|光照/, 'sensor_lux'],
  [/人体|红外/, 'sensor_pir'],
  [/门磁|门窗传感/, 'door_sensor'],
  [/台灯|桌灯/, lamp],
]

// The only thing a model may request is that the owner open the picker.
// It cannot choose a scanned device, supply credentials or approve a binding.
export function bindingIntent(text: string, items: Item[], edit?: CanvasEdit): ScanRequest | undefined {
  const proposed = edit?.item ? items[edit.item - 1] : undefined
  const canBind =
    editInstruction(text) &&
    !/(?:取消|解绑|不要|不需要|不用|暂不|以后|先别|删除|介绍|查看|查询|讲讲|多少钱|哪里|如何|怎么|还没|未绑定的原因)/.test(
      text,
    )
  if (!canBind) return
  const mi = /米家|小米|mijia|xiaomi/i.test(text)
  const explicit = /扫码|绑定|配对|接入/.test(text)
  const adding =
    mi && /(?:新增|新建|添加|放一|加一|拖一|拖到画布|摆一|画一|布放|装一|配置一|[加放拖摆装]个|[加放摆]盏)/.test(text)
  const mentioned = named(
    compact(text),
    items.filter((i) => i.typeKey === lamp),
  )
  const item = mentioned.length === 1 ? items.find((i) => i.id === mentioned[0].id) : proposed
  // Existing icons can be repositioned even when the lamp is offline.
  if (!explicit && !adding && isMovement(text) && (mentioned.length || edit?.op === 'moveItem')) return
  const physical = edit?.typeKey === lamp || isIdentity(edit?.typeKey ?? '')
  const needsControl = edit?.op === 'control' && item?.typeKey === lamp && !bindingComplete(mijiaBindingOf(item))
  const opening = edit?.op === 'bindDevice' && (mi || explicit || item?.typeKey === lamp)
  if (!needsControl && !opening && !(explicit && mi) && !(edit?.op === 'addItem' && (physical || mi)) && !adding) return
  if (item?.typeKey === lamp && (needsControl || opening || explicit) && !adding)
    return { title: item.name, itemId: item.id, typeKey: lamp }
  const kind = models.find(([pattern]) => pattern.test(text))?.[1]
  const typeKey = kind ?? (physical && !/米家智能设备|米家智能家具/.test(text) ? edit?.typeKey : undefined)
  return { title: typeKey === lamp ? '米家智能台灯' : '米家智能设备', typeKey }
}

export function bindingSummary(item?: Item, online?: boolean) {
  if (!item) return '已取消绑定。没有继续移动或控制设备。'
  const label = [item.roomName, item.name].filter(Boolean).join(' · ')
  const status = isIdentity(item.typeKey)
    ? '已关联身份，未接入实时读数。'
    : online
      ? '已绑定，连接测试通过。'
      : '已绑定，尚未确认设备在线。'
  return '「' + label + '」' + status + '我会等你决定下一步，未自动移动或执行设备指令。'
}
