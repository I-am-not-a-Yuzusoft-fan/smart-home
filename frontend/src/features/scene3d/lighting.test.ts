import { expect, it } from 'vitest'
import { daylightAt, roomLight } from './lighting.ts'

it('uses local dawn and dusk and supports both test overrides', () => {
  const at = (hour: number) => new Date(2026, 0, 1, hour, 30)
  expect([0, 5, 6, 7, 12, 17, 18, 19, 23].map(h => daylightAt(at(h), 'auto')))
    .toEqual([0, 0, 0.5, 1, 1, 1, 0.5, 0, 0])
  expect(daylightAt(at(0), 'day')).toBe(1)
  expect(daylightAt(at(12), 'night')).toBe(0)
})

it.each(['desk_lamp', 'lamp', 'homekit_desk_lamp', 'mijia_desk_lamp'])(
  '%s lights only its room, following brightness, power and color temperature',
  (typeKey) => {
    const rooms = [{ hash: 'study', ring: [{x:0,y:0}, {x:10,y:0}, {x:10,y:10}, {x:0,y:10}] }]
    const item = { x: 5, y: 5, typeKey }
    const lamp = { item, vals: { brightness: 50, color_temp: 2700 }, isOn: true }
    const lit = roomLight(rooms, [lamp], 0).get('study')!
    expect(lit.r).toBeGreaterThan(lit.b)
    expect(roomLight(rooms, [{ ...lamp, isOn: false }], 0).size).toBe(0)
    expect(roomLight(rooms, [{ ...lamp, vals: { brightness: 0 } }], 0).get('study')?.r).toBe(0)
    expect(roomLight(rooms, [lamp, lamp], 0).get('study')!.r).toBeCloseTo(2 * lit.r)
    expect(roomLight(rooms, [lamp], 1).get('study')!.r).toBeLessThan(lit.r)
    expect(roomLight(rooms, [{ ...lamp, item: { ...item, x: 20 } }], 0).size).toBe(0)
  },
)
