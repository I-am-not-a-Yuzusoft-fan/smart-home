import { describe, expect, it } from 'vitest'
import { tracePlan, checkDraft, components } from './trace.ts'
import { dimensions, readRaster } from './raster.ts'

// Independent centimetre grid with a 100 cm door, 160 cm window and an interior T-junction.
function raster() {
  const width = 720, height = 560
  const data = new Uint8ClampedArray(width * height * 4).fill(255)
  function ink(x: number, y: number, w: number, h: number, shade = 48) {
    for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) {
      const i = (yy * width + xx) * 4
      data[i] = data[i + 1] = data[i + 2] = shade
    }
  }
  ink(30, 30, 660, 20)
  ink(30, 510, 660, 20)
  ink(30, 30, 20, 500)
  ink(670, 30, 20, 500)
  ink(354, 40, 12, 480)
  ink(110, 30, 160, 20, 255)
  ink(110, 34, 160, 2, 120)
  ink(110, 46, 160, 2, 120)
  ink(350, 180, 20, 100, 255)
  ink(360, 180, 100, 2, 120)
  ink(40, 12, 640, 1, 0) // dimension line
  ink(230, 200, 12, 15, 0) // label
  return { data, width, height }
}

describe('自动描图', () => {
  it('拒绝非位图、截断头、尺寸过大和无效比例', async () => {
    const png = new Uint8Array([137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,32,0,0,0,32,0])
    expect(dimensions(png)).toEqual([8192, 8192])
    const jpeg = new Uint8Array([255,216,255,192,0,8,8,1,0,2,0,0])
    expect(dimensions(jpeg)).toEqual([512, 256])
    expect(() => dimensions(jpeg.subarray(0, 10))).toThrow()
    expect(() => dimensions(new TextEncoder().encode('<svg/>'))).toThrow()
    await expect(readRaster(new File([png], 'sample.jpg'))).rejects.toThrow(/1600/)
    await expect(readRaster(new File([new ArrayBuffer(5 * 1024 * 1024 + 1)], 'large.png'))).rejects.toThrow(/5 MB/)
    const r = raster()
    for (const scale of [0, Infinity, NaN, 0.01, 12]) expect(() => tracePlan(r, scale)).toThrow()
    expect(() => tracePlan({ ...r, width: 5000 }, 1)).toThrow()
    expect(() => tracePlan({ ...r, height: 0 }, 1)).toThrow()
  })
  it('阻止悬空端点、重复墙、重叠门窗和多个楼层直接应用', () => {
    const { walls } = tracePlan(raster(), 1)
    const other = walls.map(w => ({ ...w, ax: w.ax + 750, bx: w.bx + 750 }))
    expect(components([...walls, ...other]).map(g => g.length)).toEqual([5, 5])
    expect(checkDraft([...walls, ...other])).toContain('独立')
    expect(checkDraft([...walls, walls[0]])).toContain('重叠')
    expect(checkDraft(walls.slice(1))).toContain('悬空')
    const door = walls.find(w => w.openings.length > 0)!
    door.openings.push(door.openings[0])
    expect(checkDraft(walls)).toContain('重叠')
  })
  it('校准后保留贯通隔墙与开口，排除标注和细尺寸线', () => {
    const draft = tracePlan(raster(), 1)
    expect(draft.walls).toHaveLength(5)
    expect(draft.walls.flatMap(w => w.openings).map(o => o.kind).sort()).toEqual(['door', 'window'])
    expect(checkDraft(draft.walls)).toBe('')
    expect(draft.walls[0]).toMatchObject({ ax: 40, ay: 40, bx: 680, by: 40, thickness: 20 })
  })
})
