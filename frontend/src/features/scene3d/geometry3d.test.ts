import { describe, expect, it } from 'vitest'
import type { Opening, Wall } from '../../api/client.ts'
import { resolveModelSpec } from '../assets/modelCatalog.ts'
import { resolveRoomTextureSpec } from '../assets/textures.ts'
import {
  WALL_HEIGHT_CUTAWAY_M,
  WALL_HEIGHT_FULL_M,
  colorTempToHex,
  computeItemElevationM,
  computePlanBoundsM,
  computeWallCutouts,
  planPointTo3D,
  planRotationTo3DYaw,
  sampleArcWallCenterlineM,
} from './geometry3d.ts'

describe('geometry3d pure mapping (Seam 1)', () => {
  it('maps 2D cm coordinates and clockwise rotation to 3D meters Y-up', () => {
    expect(planPointTo3D(400, 300, 120)).toEqual({ x: 4, y: 1.2, z: 3 })
    expect(planRotationTo3DYaw(90)).toBeCloseTo(-Math.PI / 2, 6)
    expect(planRotationTo3DYaw(180)).toBeCloseTo(-Math.PI, 6)
  })

  it('computes clamped door and window cutouts on straight walls in full and cutaway modes', () => {
    const wall: Wall = {
      id: 'w1',
      aId: 'c1',
      bId: 'c2',
      ax: 0,
      ay: 0,
      bx: 400,
      by: 0,
      thickness: 10,
      arcExtent: 0,
    }
    const openings: Opening[] = [
      { id: 'o1', wallId: 'w1', kind: 'door', offset: 100, width: 90, height: 210, sill: 0 },
      { id: 'o2', wallId: 'w1', kind: 'window', offset: 240, width: 120, height: 120, sill: 90 },
      { id: 'o3', wallId: 'other-wall', kind: 'door', offset: 50, width: 80, height: 210, sill: 0 },
    ]
    const full = computeWallCutouts(wall, openings, WALL_HEIGHT_FULL_M)
    expect(full).toHaveLength(2)
    expect(full[0].kind).toBe('door')
    expect(full[0].startM).toBeCloseTo(1, 5)
    expect(full[0].endM).toBeCloseTo(1.9, 5)
    expect(full[0].topM).toBeCloseTo(2.1, 5)
    expect(full[1].kind).toBe('window')
    expect(full[1].startM).toBeCloseTo(2.4, 5)
    expect(full[1].endM).toBeCloseTo(3.6, 5)
    expect(full[1].sillM).toBeCloseTo(0.9, 5)

    const cutaway = computeWallCutouts(wall, openings, WALL_HEIGHT_CUTAWAY_M)
    expect(cutaway[0].topM).toBeCloseTo(WALL_HEIGHT_CUTAWAY_M - 0.02, 4)
    expect(cutaway[1].topM).toBeCloseTo(WALL_HEIGHT_CUTAWAY_M - 0.02, 4)
  })

  it('samples arc wall centerline points in meters', () => {
    const arcWall: Wall = {
      id: 'wa',
      aId: 'c1',
      bId: 'c2',
      ax: 0,
      ay: 0,
      bx: 200,
      by: 0,
      thickness: 10,
      arcExtent: 90,
    }
    const pts = sampleArcWallCenterlineM(arcWall)
    expect(pts.length).toBeGreaterThan(5)
    expect(pts[0]).toEqual({ x: 0, z: 0 })
    expect(pts[pts.length - 1].x).toBeCloseTo(2, 4)
  })

  it('computes mount elevations and adapts ceiling/wall items to cutaway height', () => {
    expect(computeItemElevationM('sofa', 'floor', WALL_HEIGHT_FULL_M)).toBe(0)
    expect(computeItemElevationM('ceiling_light', 'ceiling', WALL_HEIGHT_FULL_M)).toBeCloseTo(2.76, 4)
    expect(computeItemElevationM('smart_lock', 'wall', WALL_HEIGHT_FULL_M)).toBeCloseTo(1.02, 4)
    expect(computeItemElevationM('ac', 'floor', WALL_HEIGHT_FULL_M)).toBeCloseTo(2.15, 4)
    expect(computeItemElevationM('ac', 'floor', WALL_HEIGHT_CUTAWAY_M)).toBeLessThan(WALL_HEIGHT_CUTAWAY_M)
  })

  it('maps room kinds to CC0 textures with neutral oak default for unnamed rooms', () => {
    expect(resolveRoomTextureSpec('living').key).toBe('wood_living')
    expect(resolveRoomTextureSpec('bedroom').key).toBe('wood_bedroom')
    expect(resolveRoomTextureSpec('kitchen').key).toBe('tile_wet')
    expect(resolveRoomTextureSpec('bathroom').key).toBe('tile_wet')
    expect(resolveRoomTextureSpec('balcony').key).toBe('stone_balcony')
    expect(resolveRoomTextureSpec(undefined).key).toBe('wood_living')
  })

  it('resolves GLB furniture, procedural devices, and FR-2.4 unknown custom item types', () => {
    expect(resolveModelSpec({ key: 'sofa', kind: 'furniture', mount: 'floor' }).strategy).toBe('glb')
    expect(resolveModelSpec({ key: 'ac', kind: 'device', mount: 'floor' }).strategy).toBe('procedural')
    const custom = resolveModelSpec({ key: 'custom_robot_vacuum', kind: 'device', mount: 'floor' })
    expect(custom.strategy).toBe('procedural')
    expect(custom.heightM).toBeGreaterThan(0)
  })

  it('maps color temperature smoothly from warm 2700K to cool 6500K and computes bounds', () => {
    expect(colorTempToHex(2700)).toBe('#ffbe73')
    expect(colorTempToHex(6500)).toBe('#dceeff')
    const bounds = computePlanBoundsM({
      corners: [
        { id: '1', x: 0, y: 0 },
        { id: '2', x: 980, y: 540 },
      ],
      walls: [],
    })
    expect(bounds.centerX).toBeCloseTo(4.9, 4)
    expect(bounds.centerZ).toBeCloseTo(2.7, 4)
  })
})
