import { describe, expect, it } from 'vitest'
import type { Item, ItemType, Opening, Wall } from '../../api/client.ts'
import {
  checkItemPlacementCollision,
  resolveTabletopElevationM,
  snapFloorItemToWall,
} from './collision.ts'

const makeTypes = () =>
  new Map<string, ItemType>([
    ['sofa', { key: 'sofa', kind: 'furniture', name: '沙发', mount: 'floor', defaultWidth: 180, defaultDepth: 80, capabilities: [], capabilitiesVersion: 1 }],
    ['wardrobe', { key: 'wardrobe', kind: 'furniture', name: '衣柜', mount: 'floor', defaultWidth: 160, defaultDepth: 60, capabilities: [], capabilitiesVersion: 1 }],
    ['desk', { key: 'desk', kind: 'furniture', name: '书桌', mount: 'floor', defaultWidth: 140, defaultDepth: 70, capabilities: [], capabilitiesVersion: 1 }],
    ['desk_lamp', { key: 'desk_lamp', kind: 'device', name: '台灯', mount: 'floor', defaultWidth: 24, defaultDepth: 24, capabilities: [], capabilitiesVersion: 1 }],
    ['ceiling_light', { key: 'ceiling_light', kind: 'device', name: '吸顶灯', mount: 'ceiling', defaultWidth: 40, defaultDepth: 40, capabilities: [], capabilitiesVersion: 1 }],
  ])

describe('spatial collision, tabletop elevation & wall snap', () => {
  const wallTop: Wall = { id: 'w1', aId: 'c1', bId: 'c2', ax: 0, ay: 0, bx: 400, by: 0, thickness: 10, arcExtent: 0 }
  const doorOnTop: Opening = { id: 'o1', wallId: 'w1', kind: 'door', offset: 100, width: 90, height: 210, sill: 0 }

  it('blocks floor furniture colliding with another floor item or door clearance zone', () => {
    const types = makeTypes()
    const existing: Item[] = [
      { id: 'i1', typeKey: 'sofa', kind: 'furniture', name: '三人沙发', x: 250, y: 150, rotation: 0 },
    ]

    // Colliding with door clearance on wall w1 (x=100..190, y=0..~55)
    const hitDoor = checkItemPlacementCollision(
      { id: 'i2', typeKey: 'wardrobe', x: 145, y: 40, rotation: 0 },
      existing,
      [wallTop],
      [doorOnTop],
      types,
    )
    expect(hitDoor.ok).toBe(false)
    if (!hitDoor.ok) expect(hitDoor.blockerName).toBe('房门通道')

    // Colliding with existing sofa
    const hitSofa = checkItemPlacementCollision(
      { id: 'i2', typeKey: 'wardrobe', x: 260, y: 160, rotation: 0 },
      existing,
      [wallTop],
      [doorOnTop],
      types,
    )
    expect(hitSofa.ok).toBe(false)
    if (!hitSofa.ok) expect(hitSofa.blockerName).toBe('三人沙发')

    // Clear spot passes
    const clear = checkItemPlacementCollision(
      { id: 'i2', typeKey: 'wardrobe', x: 320, y: 260, rotation: 0 },
      existing,
      [wallTop],
      [doorOnTop],
      types,
    )
    expect(clear.ok).toBe(true)
  })

  it('allows overhead lights and elevates tabletop lamps on desks in 3D', () => {
    const types = makeTypes()
    const desk: Item = { id: 'd1', typeKey: 'desk', kind: 'furniture', name: '书桌', x: 200, y: 200, rotation: 0 }
    const lamp: Item = { id: 'l1', typeKey: 'desk_lamp', kind: 'device', name: '台灯', x: 210, y: 195, rotation: 0 }

    expect(checkItemPlacementCollision(lamp, [desk], [wallTop], [doorOnTop], types).ok).toBe(true)
    expect(
      checkItemPlacementCollision(
        { id: 'cl1', typeKey: 'ceiling_light', x: 200, y: 200, rotation: 0 },
        [desk],
        [wallTop],
        [doorOnTop],
        types,
      ).ok,
    ).toBe(true)

    expect(resolveTabletopElevationM(lamp, [desk, lamp], types)).toBeCloseTo(0.76, 3)
    expect(resolveTabletopElevationM({ ...lamp, x: 50, y: 50 }, [desk, lamp], types)).toBe(0)
  })

  it.each(['desk_lamp','lamp','mijia_desk_lamp','homekit_desk_lamp','mijia_sensor_th','mijia_sensor_lux'])(
    '%s can sit on a rotated table but not inside a wall, door opening or another object',
    (key) => {
      const types=makeTypes()
      types.set(key,{...types.get('desk_lamp')!,key})
      const desk:Item={id:'table',kind:'furniture',typeKey:'desk',name:'书桌',x:200,y:200,rotation:90}
      const lamp:Item={id:'lamp',kind:'device',typeKey:key,name:'灯',x:200,y:260,rotation:0}
      const clear=(candidate:Item,items:Item[])=>checkItemPlacementCollision(candidate,items,[wallTop],[doorOnTop],types).ok
      expect(clear(lamp,[desk])).toBe(true)
      expect(clear(desk,[lamp])).toBe(true)
      expect(clear(lamp,[{...desk,typeKey:'sofa'}])).toBe(false)
      expect(clear({...desk,typeKey:'sofa'},[lamp])).toBe(false)
      expect(clear(lamp,[{...lamp,id:'other'}])).toBe(false)
      expect(clear({...lamp,x:245,y:200},[desk])).toBe(false)
      expect(clear({...lamp,x:100,y:8},[])).toBe(false)
      expect(clear({...lamp,x:145,y:40},[])).toBe(false)
      expect(clear(lamp,[lamp,{...lamp,id:'ceiling',typeKey:'ceiling_light'}])).toBe(true)
      expect(resolveTabletopElevationM(lamp,[lamp,desk],types)).toBeCloseTo(.76,3)
    })

  it('snaps floor furniture flush against nearby straight wall with aligned rotation', () => {
    const snapped = snapFloorItemToWall('wardrobe', 300, 42, 60, 15, [wallTop])
    expect(snapped.snapped).toBe(true)
    // wall thickness 10/2 + depth 60/2 + 2 = 37cm from wall y=0
    expect(snapped.y).toBeCloseTo(37, 1)
    expect(snapped.rotation).toBe(0)
  })
})
