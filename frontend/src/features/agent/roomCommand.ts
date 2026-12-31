import type { RoomSpec } from './client.ts'

const kinds: Record<string, string> = {
  客厅: 'living',
  起居室: 'living',
  卧室: 'bedroom',
  主卧: 'bedroom',
  次卧: 'bedroom',
  儿童房: 'bedroom',
  书房: 'study',
  厨房: 'kitchen',
  卫生间: 'bathroom',
  浴室: 'bathroom',
  阳台: 'balcony',
  走廊: 'hallway',
  过道: 'hallway',
}
const kindPattern = new RegExp(Object.keys(kinds).join('|'), 'g')

export const exampleRoom = '画一个 5 米 × 4 米的客厅，茶几上放一盏台灯'

export function drawingRequest(text: string) {
  return (
    /画|绘制|新建|创建|生成|设计|建一个/.test(text) &&
    /房间|户型|平米|平方|㎡|m²|客厅|卧|书房|卫生间|阳台|厨房|起居室|走廊|浴室|过道/.test(text)
  )
}

// Local mode deliberately handles a small, explicit grammar. Full AI does not
// use this parser, even if its provider is offline.
export function roomCommand(text: string): RoomSpec | undefined {
  const t = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s/g, '')
    .replaceAll('厘米', 'cm')
    .replaceAll('公分', 'cm')
    .replaceAll('米', 'm')
  if (
    !drawingRequest(text) ||
    /不要|别画|取消|不放|不需要|删除|移除|清空|[+-]\d|门|窗|客餐厅|多个|两[间张盏]|[2-9][间张盏]|沙发|餐桌|床|椅|柜|风扇|吊灯|吸顶|落地灯|位置|左边|右边|靠墙|角落|L形|异形|环形|圆形/i.test(
      t,
    )
  )
    return
  const names = [...new Set(t.match(kindPattern) ?? [])]
  if (names.length > 1) return
  const name = names[0] ?? '房间'
  const room: RoomSpec = { name, kind: kinds[name] ?? 'living', furniture: [] }
  const sides = t.match(
    /(\d+(?:\.\d+)?)(cm|m)?(?:[x*×✕乘]|[，,、]?(?:宽度?|长(?:度)?|进深|深度?)(?:为)?)(\d+(?:\.\d+)?)(cm|m)?/,
  )
  const area = t.match(/(\d+(?:\.\d+)?)(?:平方m?|平m?|㎡|m2)/)
  if (sides && !area) {
    room.widthCm = Math.round(Number(sides[1]) * ((sides[2] ?? sides[4]) === 'cm' ? 1 : 100))
    room.depthCm = Math.round(Number(sides[3]) * ((sides[4] ?? sides[2]) === 'cm' ? 1 : 100))
  } else if (area && !sides) room.areaM2 = Number(area[1])
  else return
  if (t.includes('茶几') && t.includes('书桌')) return
  const support = t.includes('茶几') ? '茶几' : t.includes('书桌') ? '书桌' : undefined
  if (support) room.furniture.push({ typeKey: support === '茶几' ? 'table' : 'desk', name: support })
  if (t.includes('灯')) room.furniture.push({ typeKey: 'desk_lamp', name: '台灯', on: support })
  return room
}
