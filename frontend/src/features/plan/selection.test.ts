import { describe, expect, it } from 'vitest'
import type { Item, ItemType, Wall } from '../../api/client.ts'
import { bounds, changeSelection, itemPath, looseEnds, rectangle, selectRegion, validPolygon, wallPath } from './selection.ts'

const wall = (id: string, ax: number, ay: number, bx: number, by: number, arcExtent = 0): Wall =>
  ({ id, ax, ay, bx, by, arcExtent, aId: id + 'a', bId: id + 'b', thickness: 10 })
const item: Item = { id: 'sofa', typeKey: 'sofa', kind: 'furniture', name: '沙发', x: 50, y: 50, rotation: 90 }
const type = { defaultWidth: 80, defaultDepth: 20 } as ItemType
const types = new Map([['sofa', type]])
const box = rectangle({ x: 30, y: 30 }, { x: 70, y: 70 })

describe('户型选区', () => {
  it('全包框选保留压边对象，交叉框选命中两端都在外部的墙及旋转家具', () => {
    const walls = [wall('inside',30,30,40,50),wall('cross',20,40,100,40),wall('out',0,0,20,30)]
    expect(selectRegion(box, false, walls, [item], types)).toEqual({ wallIds: ['inside'], itemIds: [] })
    expect(selectRegion(box, true, walls, [item], types)).toEqual({ wallIds: ['inside','cross'], itemIds: ['sofa'] })
    expect(bounds(itemPath(item,type))).toMatchObject({ top: 10, bottom: 90, x: 50, y: 50 })
  })

  it('多边形落在物品内部也可相交选中，自交或退化区域无效', () => {
    const triangle = [{x:49,y:50},{x:51,y:50},{x:50,y:52}]
    expect(validPolygon(triangle)).toBe(true)
    expect(selectRegion(triangle, true, [], [item], types).itemIds).toEqual(['sofa'])
    expect(validPolygon([box[0],box[2],box[1],box[3]])).toBe(false)
    expect(validPolygon([{x:1,y:1},{x:2,y:2},{x:3,y:3}])).toBe(false)
  })

  it('按弧墙真实路径框选，不把弦上的点视为命中', () => {
    const arc = wall('arc',0,50,100,50,180)
    expect(selectRegion(box, true, [arc], [], types).wallIds).toEqual([])
    expect(bounds(wallPath(arc)).top).toBeCloseTo(0)
  })

  it('追加和切换对象均不产生重复 ID', () => {
    const a = { wallIds: ['one'], itemIds: ['two'] }
    expect(changeSelection(a,a)).toEqual(a)
    expect(changeSelection(a,a,true)).toEqual({ wallIds: [], itemIds: [] })
  })
})

it('定位仅圈出悬空端点，接在墙中间或其他端点的连接点除外', () => {
  const walls = [wall('base',0,0,100,0), wall('branch',50,0,50,80),wall('last',50,80,80,80)]
  expect(looseEnds(walls,new Set(['branch','last']))).toEqual([{x:80,y:80}])
  expect(looseEnds(walls,new Set())).toEqual([])
})
