import type { Item, ItemType } from '../../api/client'
import { MIJIA_SCAN, requiresMijiaBinding } from '../device/mijiaIdentity'
import { isDirectMaterial } from '../plan/materials'
import type { ScanRequest } from './bindingIntent'
import type { Draft, ImportItem } from './client'

// A furniture export is geometry, not permission to register a device.
// Run after alignment so the suggested point is in the new plan's space.
// Scan cards live only in this dialog. No IDs, driver attributes or grants
// are copied from the file, even when it was exported by the same family.
export function partitionImport(input: Draft, types: readonly ItemType[], current: readonly Pick<Item, 'name'>[]) {
  const catalog = new Map(types.map((t) => [t.key, t]))
  const occupied = new Set(current.map((i) => i.name.trim()))
  const items: ImportItem[] = []
  const scans: ScanRequest[] = []
  let existing = 0
  for (const i of input.items ?? []) {
    const type = catalog.get(i.typeKey)
    const registered = requiresMijiaBinding(i.typeKey)
    if (!registered && (!type || isDirectMaterial(type))) {
      // Unknown types still go through the server's normal validation.
      items.push(i)
      continue
    }
    if (occupied.has(i.name.trim())) {
      existing++
      continue
    }
    const label = Array.from(i.name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').trim())
      .slice(0, 48)
      .join('')
    scans.push({
      title: label || '米家智能设备',
      typeKey: registered && i.typeKey !== MIJIA_SCAN ? i.typeKey : undefined,
      point: [i.x, i.y].every((n) => Number.isFinite(n) && n >= 0 && n <= 5000) ? { x: i.x, y: i.y } : undefined,
    })
  }
  const draft = items.length || input.walls.length ? { ...input, items } : undefined
  return { draft, scans, existing }
}
