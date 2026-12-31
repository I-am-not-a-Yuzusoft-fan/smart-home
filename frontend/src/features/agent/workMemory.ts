import type { SpatialRelation } from './client'
import type { CanvasEdit } from './editorActions'
import type { Scene } from './sceneReferences'
import { isTable } from '../plan/tabletop'

type Phase = 'requested' | 'blocked' | 'applied'
type Location = {
  phase: Phase
  relation?: SpatialRelation
  againstWall?: boolean
  surface?: 'floor' | 'tabletop'
}
// Only descriptive slots live between turns. Never keep an executable edit,
// token, user text, room geometry or an old canvas index here. A minimal
// observed pose (subject and landmark only) detects undo and manual drags.
// These numbers stay in the scoped tab, never in the model hint.
type Place = Location & { anchorId?: string; roomHash?: string; observed?: number[] }
export type WorkFocus = {
  id: string
  selection?: string
  inferred?: boolean
  passive?: boolean
  controlEnded?: boolean
  controlAt?: number
  lostAnchor?: boolean
  place?: Place
}

// A short instruction can refer to a live target, never to a saved layout.
// Expire it even when the tab was left open or timers were suspended.
export function liveFocus(focus?: WorkFocus): WorkFocus | undefined {
  if (!focus || focus.controlEnded || focus.inferred || focus.passive) return focus
  return { ...focus, controlAt: Date.now() }
}

export function endControlFocus(focus?: WorkFocus): WorkFocus | undefined {
  if (!focus || focus.controlEnded) return focus
  return { ...focus, controlEnded: true, controlAt: undefined }
}

export function canContinueControl(focus?: WorkFocus): focus is WorkFocus {
  if (!focus || focus.controlEnded || focus.inferred || focus.passive || focus.controlAt === undefined) return false
  const age = Date.now() - focus.controlAt
  return age >= 0 && age < 300_000
}

export type PlacementContext = Location & { anchor?: number; roomIndex?: number }
const relations: SpatialRelation[] = [
  'beside',
  'left',
  'right',
  'above',
  'below',
  'center',
  'topLeft',
  'topRight',
  'bottomLeft',
  'bottomRight',
]
const ref = (x: unknown): x is string => typeof x === 'string' && x.length > 0 && x.length <= 128 && !/\s/.test(x)
export function decodeFocus(raw: unknown): WorkFocus | undefined {
  if (!raw || typeof raw !== 'object' || !('id' in raw) || !ref(raw.id)) return
  // A restored layout can resolve “move it to the right”. It cannot supply
  // an implicit device for “switch on” in a new editor/model session.
  const result: WorkFocus = { id: raw.id, controlEnded: true }
  if ('lostAnchor' in raw && raw.lostAnchor === true) result.lostAnchor = true
  if ('inferred' in raw && raw.inferred === true) result.inferred = true
  if ('passive' in raw && raw.passive === true) result.passive = true
  if ('selection' in raw && ref(raw.selection)) result.selection = raw.selection
  if (!('place' in raw) || !raw.place || typeof raw.place !== 'object') return result
  const v = raw.place as Partial<Place>
  if (v.phase !== 'requested' && v.phase !== 'applied' && v.phase !== 'blocked') return result
  const place: Place = { phase: v.phase }
  if (v.anchorId !== undefined && (!ref(v.anchorId) || v.anchorId === result.id)) return result
  if (v.roomHash !== undefined && !ref(v.roomHash)) return result
  if (ref(v.anchorId)) place.anchorId = v.anchorId
  if (ref(v.roomHash)) place.roomHash = v.roomHash
  if (v.relation && relations.includes(v.relation)) place.relation = v.relation
  if (v.surface === 'floor' || v.surface === 'tabletop') place.surface = v.surface
  if (v.againstWall === true) place.againstWall = true
  if (v.observed !== undefined) {
    if (
      !Array.isArray(v.observed) ||
      v.observed.length !== (place.anchorId ? 6 : 3) ||
      !v.observed.every(Number.isFinite)
    )
      return result
    place.observed = v.observed
  }
  if (place.anchorId || place.roomHash || place.relation || place.againstWall) result.place = place
  return result
}

export function placeFor(scene: Scene, edit: CanvasEdit, phase: Phase): Place | undefined {
  if (edit.op !== 'moveItem' || !edit.item) return
  const anchorId = scene.items[(edit.onto ?? edit.near ?? 0) - 1]?.id
  const roomHash = scene.rooms[(edit.roomIndex ?? 0) - 1]?.hash
  if (!anchorId && !roomHash && !edit.relation && !edit.againstWall) return
  if (anchorId === scene.items[edit.item - 1]?.id) return
  return {
    anchorId,
    roomHash,
    phase,
    relation: edit.relation,
    againstWall: edit.againstWall || undefined,
    surface: edit.onto ? 'tabletop' : edit.onFloor ? 'floor' : undefined,
  }
}

export type Landing = { x: number; y: number }
function observedPose(scene: Scene, focus: WorkFocus, to?: Landing) {
  const subject = scene.items.find((i) => i.id === focus.id)
  const anchor = scene.items.find((i) => i.id === focus.place?.anchorId)
  if (!subject || (!anchor && focus.place?.anchorId)) return
  const pose = [to?.x ?? subject.x, to?.y ?? subject.y, subject.rotation]
  if (anchor) pose.push(anchor.x, anchor.y, anchor.rotation)
  if (pose.every((v): v is number => typeof v === 'number' && Number.isFinite(v))) return pose
}
export function markObserved(scene: Scene, focus: WorkFocus, to?: Landing): WorkFocus {
  if (!focus.place) return focus
  const observed = observedPose(scene, focus, to)
  return observed ? { ...focus, place: { ...focus.place, observed } } : focus
}

// Rebase by identity every time. Missing landmarks invalidate the whole
// reference, never just the missing field ("left of a desk" ≠ "room left").
export function describePlace(scene: Scene, focus?: WorkFocus): PlacementContext | undefined {
  const p = focus?.place
  if (!focus || !p) return
  const subject = scene.items.find((i) => i.id === focus.id)
  if (!subject) return
  if (p.observed) {
    const actual = observedPose(scene, focus)
    if (!actual || p.observed.some((x, k) => Math.abs(x - actual[k]) > 0.01)) return
  }
  // An undo or manual drag supersedes a previous tool receipt. A blocked
  // goal is still valid precisely when the object has not moved yet.
  if (
    p.phase === 'applied' &&
    ((p.surface === 'floor' && subject.supportedBy) || (p.surface === 'tabletop' && subject.supportedBy !== p.anchorId))
  )
    return
  const anchor = p.anchorId ? scene.items.findIndex((i) => i.id === p.anchorId) + 1 : undefined
  const roomIndex = p.roomHash ? scene.rooms.findIndex((r) => r.hash === p.roomHash) + 1 : undefined
  if (anchor === 0 || roomIndex === 0 || focus.id === p.anchorId) return
  if (p.surface === 'tabletop' && (!anchor || !isTable(scene.items[anchor - 1].typeKey) || p.relation || p.againstWall))
    return
  return { phase: p.phase, anchor, roomIndex, relation: p.relation, surface: p.surface, againstWall: p.againstWall }
}
