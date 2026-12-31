import type { ItemType } from '../../api/client'
import { isMijiaType } from '../device/binding'
import { MIJIA_SCAN, requiresMijiaBinding } from '../device/mijiaIdentity'

// A scan starts with a point, never an ItemType. Only the confirmed device
// supplies the type, dimensions and capabilities of the eventual item.
export const mijiaMaterial = { action: 'scan', key: MIJIA_SCAN, name: '米家智能设备' } as const
export type Material = typeof mijiaMaterial | { action: 'place'; type: ItemType }

export function isDirectMaterial(type: ItemType): boolean {
  return !isMijiaType(type) && !requiresMijiaBinding(type.key)
}

export function planMaterials(types: readonly ItemType[], canScan: boolean): Material[] {
  const entries: Material[] = canScan ? [mijiaMaterial] : []
  for (const type of types) {
    if (isDirectMaterial(type)) entries.push({ action: 'place', type })
  }
  return entries
}
