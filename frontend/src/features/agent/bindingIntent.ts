import type { Item } from '../../api/client'
import { mijiaReady } from '../device/binding'
import type { CanvasEdit } from './editorActions'
import { isMijiaSensor as isIdentity, MIJIA_LAMP as lamp, requiresMijiaBinding } from '../device/mijiaIdentity'
import { mijiaMaterial } from '../plan/materials'
import { compact, editInstruction, isMovement, mentionedRoomLabels, named } from './movement'
import { withdrawnRequest } from './spokenTurn'

export { isIdentity }
export type ScanRequest = {
  title: string
  itemId?: string
  typeKey?: string
  clarification?: string
  point?: { x: number; y: number }
}
type Room = { name?: string | null }
const models: [RegExp, string][] = [
  [/温湿度|温度计|湿度计/, 'sensor_th'],
  [/照度|光照/, 'sensor_lux'],
  [/人体|红外/, 'sensor_pir'],
  [/门磁|门窗传感/, 'door_sensor'],
  [/台灯|桌灯/, lamp],
]

function bindingRooms(phrase: string, items: Item[], rooms: readonly Room[]) {
  return mentionedRoomLabels(phrase, [
    ...rooms.map((r) => r.name),
    ...items.map((i) => i.roomName),
    ...(phrase.match(/主卧|次卧|卧室|客厅|书房|厨房|餐厅|卫生间|浴室|阳台|儿童房|走廊|玄关/g) ?? []),
  ])
}

// The only thing a model may request is that the owner open the picker.
// It cannot choose a scanned device, supply credentials or approve a binding.
export function bindingIntent(
  text: string,
  items: Item[],
  edit?: CanvasEdit,
  rooms: readonly Room[] = [],
): ScanRequest | undefined {
  // A replacement clause keeps the requested integration, but not the
  // earlier room, category or proposed item (e.g. "台灯算了，改绑门磁").
  const replacement = text.match(/(?:^|[，,。；;])\s*(?:改绑定?|改为绑定|改成绑定)(.+)$/)?.[1]
  const proposed = !replacement && edit?.item ? items[edit.item - 1] : undefined
  const phrase = compact(replacement ?? text)
  const canBind =
    !withdrawnRequest(text) &&
    editInstruction(text) &&
    !/(?:取消|解绑|不要|不需要|不用|暂不|以后|先别|删除|介绍|查看|查询|讲讲|多少钱|哪里|如何|怎么|还没|未绑定的原因)/.test(
      text,
    )
  if (!canBind) return
  const mi = /米家|小米|mijia|xiaomi/i.test(text)
  // An unrelated or stale model selection cannot redirect ordinary controls
  // or HomeKit pairing into Mi onboarding.
  const namedDevices = named(
    phrase,
    items.filter((i) => i.kind === 'device'),
  )
  if (
    ((!mi || replacement) && /普通|模拟|仿真|homekit|苹果/i.test(phrase)) ||
    (!mi && namedDevices.length && namedDevices.every((i) => i.typeKey !== lamp))
  )
    return
  // Consume a complete reported action, including compound “扫码绑定”.
  // A later explicit request to try again still counts.
  const requested = phrase.replace(/(?:已经?|未|刚才?|没(?:有)?)(?:扫码|绑定|配对|接入)+/g, '')
  const explicit = !!replacement || /扫码|绑定|配对|接入/.test(requested)
  // "再绑定一盏" asks for another device, while "重新绑定" keeps
  // the existing item's identity for reauthorization.
  const another = /(?:再|另)(?:扫码)?(?:绑定?|接入|配对)一?[盏个台件]|(?:绑定|接入|配对)(?:另|再|多)一?[盏个台件]/.test(
    phrase,
  )
  const adding =
    mi &&
    (another ||
      /(?:新增|新建|添加|放一|加一|拖一|拖到画布|摆一|画一|布放|装一|配置一|[加放拖摆装]个|[加放摆]盏|(?:绑定|接入|配对)一?[盏个台件]?新)/.test(
        phrase,
      ))
  const generic = /(?:米家|小米|mijia|xiaomi)(?:智能)?(?:设备|家具)/.test(phrase)
  const lamps = items.filter((i) => i.typeKey === lamp)
  const mentioned = named(phrase, lamps)
  const item = mentioned.length === 1 ? lamps.find((i) => i.id === mentioned[0].id) : generic ? undefined : proposed
  // Existing icons can be repositioned even when the lamp is offline.
  if (
    !explicit &&
    !adding &&
    isMovement(text) &&
    (mentioned.length || edit?.op === 'moveItem' || /移|挪|搬/.test(text))
  )
    return
  const physical = requiresMijiaBinding(edit?.typeKey ?? '')
  const unpaired = item?.typeKey === lamp && !mijiaReady(item)
  const needsControl = edit?.op === 'control' && unpaired
  const opening = edit?.op === 'bindDevice' && (explicit || (unpaired && (mi || mentioned.length === 1)))
  const requestingDevice = edit?.op === 'addItem' && (mi || (physical && explicit))
  if (!needsControl && !opening && !(explicit && mi) && !requestingDevice && !adding) return
  const kind = models.find(([pattern]) => pattern.test(phrase))?.[1]
  // A proposed index is not evidence for choosing one of several old
  // lamps. Never turn a failed reference into a request for a new device.
  const locations = bindingRooms(phrase, items, rooms)
  const existing =
    mentioned.length ||
    item?.typeKey === lamp ||
    /重新绑定|重新配对|再次绑定/.test(phrase) ||
    (kind === lamp && explicit && locations.length && lamps.length)
  if (!adding && !generic && (!kind || kind === lamp) && existing) {
    const candidates = lamps.filter(
      (i) =>
        (!mentioned.length || mentioned.some((m) => m.id === i.id)) &&
        (!locations.length || locations.includes(compact(i.roomName ?? ''))),
    )
    if (locations.length > 1 || candidates.length !== 1) {
      const reason =
        locations.length > 1
          ? '请一次只选择一个房间'
          : candidates.length
            ? '找到了多件可能的物品'
            : '没有找到符合房间和名称的米家台灯'
      return {
        title: mijiaMaterial.name,
        clarification: reason + '，未绑定或新增设备。请说明一个房间和物品全名，或在物品详情中选择要绑定的台灯。',
      }
    }
    const target = candidates[0]
    if (needsControl && (target.id !== proposed?.id || mijiaReady(target)))
      return {
        title: mijiaMaterial.name,
        clarification: '控制目标与画布物品不符，未绑定或控制设备。请明确房间和设备名。',
      }
    return { title: [target.roomName, target.name].filter(Boolean).join(' · '), itemId: target.id, typeKey: lamp }
  }
  // Only the user's requested category may narrow the scan. A proposed type
  // for a generic request cannot select a lamp on the user's behalf.
  return { title: mijiaMaterial.name, typeKey: kind }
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
