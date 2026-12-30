import type { Item, ItemType } from '../../api/client.ts'

export type DeviceLabel = { x: number; y: number; width: number; height: number }

const intersects = (a: DeviceLabel, b: DeviceLabel) => a.x < b.x + b.width && b.x < a.x + a.width &&
  a.y < b.y + b.height && b.y < a.y + a.height

/** 在固定屏幕字号下为每个可见设备尝试上下两个位置。放不下的标签仍可从列表选择或悬停查看。 */
export function deviceLabels(items: Item[], types: Map<string, ItemType>, scale: number, selected: string | null) {
  const labels = new Map<string, DeviceLabel>()
  if (scale <= 0) return labels
  const boxes: DeviceLabel[] = []
  const devices = items.filter((it) => it.kind === 'device')
  const bounds = new Map<string, DeviceLabel>()
  for (const item of devices) {
    const type = types.get(item.typeKey)
    const radians = item.rotation * Math.PI / 180
    const c = Math.abs(Math.cos(radians))
    const s = Math.abs(Math.sin(radians))
    const w = type?.defaultWidth ?? 60
    const d = type?.defaultDepth ?? 60
    const width = c * w + s * d
    const height = s * w + c * d
    const box = { width, height, x: item.x - width / 2, y: item.y - height / 2 }
    bounds.set(item.id, box)
    boxes.push(box)
  }
  const width = 136 / scale
  const gap = 2 / scale
  for (const item of devices.sort((a, b) => Number(b.id === selected) - Number(a.id === selected))) {
    const height = (item.id === selected ? 32 : 17) / scale
    if (scale < .35 && item.id !== selected) continue
    const box = bounds.get(item.id)!
    const x = item.x - width / 2
    const candidates = [box.y - height - gap, box.y + box.height + gap]
      .map((y) => ({ x, y, width, height }))
    const chosen = candidates.find((rect) => !boxes.some((obstacle) => intersects(rect, obstacle)))
      ?? (item.id === selected ? candidates[0] : undefined)
    if (chosen) {
      labels.set(item.id, chosen)
      boxes.push(chosen)
    }
  }
  return labels
}
