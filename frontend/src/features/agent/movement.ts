import type { Draft, FurnitureMove, MoveRequest, PlanPreview } from './client.ts'

type Target = { id: string; name: string; typeKey: string; room?: string; typeName?: string }
const table = (key: string) => key === 'desk' || key === 'table'
const lamp = (key: string) => key === 'desk_lamp' || key === 'lamp'

export function isMovement(prompt: string) {
  return /移|挪|搬|放到|放在/.test(prompt)
}
export function moveCommand(prompt: string, items: Target[]): MoveRequest {
  const s = prompt.normalize('NFKC').replace(/\s/g, '').toLowerCase().replace('半米', '0.5米')
  if (/别|不要|不移|取消|撤销|如何|怎么|[?？]|[+-]\d|[一二三四五六七八九十]米/.test(s))
    throw Error('请明确要移动的物品、方向和距离，例如“茶几向右移动 30 厘米”。')
  const explicit = items.filter((i) => s.includes(i.name.normalize('NFKC').replace(/\s/g, '').toLowerCase()))
  const names = explicit.length ? explicit : items.filter((i) => i.typeName && s.includes(i.typeName))
  const matches = names.filter((i) => !names.some((o) => o.name !== i.name && o.name.includes(i.name)))
  const namedRoom = matches.filter((i) => i.room && s.includes(i.room))
  const selection = namedRoom.length ? namedRoom : matches
  const upper = selection.filter((i) => lamp(i.typeKey))
  const lower = selection.filter((i) => table(i.typeKey))
  if (
    upper.length === 1 &&
    lower.length === 1 &&
    selection.length === 2 &&
    s.includes(lower[0].name + '上') &&
    !/[左右上下]\d/.test(s)
  ) {
    return { itemId: upper[0].id, ontoId: lower[0].id, dx: 0, dy: 0 }
  }
  if (selection.length !== 1) throw Error('请指定一件物品的完整名称，重名时加上房间。')
  const direction = s.replace(selection[0].name, '').match(/[左右上下]/g)
  const n = s.match(/(\d+(?:\.\d+)?)(厘米|公分|cm|米|m)/g)
  if (direction?.length !== 1 || n?.length !== 1) throw Error('一次请指定一个方向和距离，例如“把茶几向右移 30 厘米”。')
  const value = Number.parseFloat(n[0]) * (/厘米|公分|cm/.test(n[0]) ? 1 : 100)
  if (!Number.isFinite(value) || value < 0.1 || value > 5000) throw Error('请将距离控制在 0.1 至 5000 厘米。')
  const d = direction[0]
  return {
    itemId: selection[0].id,
    dx: d === '左' ? -value : d === '右' ? value : 0,
    dy: d === '上' ? -value : d === '下' ? value : 0,
  }
}

export function moveDraft(prompt: string, draft: Draft, result: PlanPreview): Draft {
  const objects = result.layout.objects ?? []
  const move = moveCommand(
    prompt,
    objects.map((o, n) => ({ ...o, id: String(n), room: o.roomName })),
  )
  const source = objects[Number(move.itemId)]
  const dest = move.ontoId === undefined ? undefined : objects[Number(move.ontoId)]
  if (source.wall != null) throw Error('挂墙物品请在编辑器中沿墙移动。')
  const dx = dest ? dest.x - source.x : move.dx,
    dy = dest ? dest.y - source.y : move.dy
  const items = draft.items?.map((item, index) => {
    const pos = objects[index]
    if (!pos) return item
    if (pos !== source && !(table(source.typeKey) && lamp(pos.typeKey) && pos.x === source.x && pos.y === source.y))
      return item
    return { ...item, x: pos.x + dx, y: pos.y + dy }
  })
  return { ...draft, items }
}

export function draftChanges(before: PlanPreview, after: PlanPreview): FurnitureMove[] {
  const rows = after.layout.objects ?? []
  return (before.layout.objects ?? []).flatMap((old, n) => {
    const next = rows[n]
    if (
      !next ||
      old.name !== next.name ||
      old.typeKey !== next.typeKey ||
      (old.x === next.x && old.y === next.y && old.rotation === next.rotation)
    )
      return []
    return [{ ...next, id: 'draft-item-' + n, fromX: old.x, fromY: old.y }]
  })
}
