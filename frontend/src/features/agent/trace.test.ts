import { describe, expect, it } from 'vitest'
import { tracePlan, checkDraft, components, reviewMarks, detectFurnitureBlobs } from './trace.ts'
import { dimensions, readRaster, maskedRaster, maskBounds } from './raster.ts'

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
  it('遮盖写入不透明白像素，反向点选、边缘裁剪和逐步撤销不改变本机原图', () => {
    const source = raster()
    const before = source.data.slice()
    const a = maskBounds(source, { x: 65.1, y: 55.9 }, { x: -1, y: 30.25 })!
    const b = maskBounds(source, { x: 45, y: 35 }, { x: 1000, y: 1000 })!
    expect(a).toEqual({ x: 0, y: 30, width: 66, height: 26 })
    expect(b).toEqual({ x: 45, y: 35, width: 675, height: 525 })
    expect(maskBounds(source, { x: 4, y: 4 }, { x: 4, y: 9 })).toBeUndefined()
    const all = maskedRaster(source, [a, b])
    const undo = maskedRaster(source, [a])
    const at = (x: number, y: number) => (y * source.width + x) * 4
    expect(Array.from(all.data.slice(at(360, 145), at(361, 145)))).toEqual([255, 255, 255, 255])
    expect(undo.data[at(360, 145)]).toBe(48)
    expect(undo.data[at(48, 40)]).toBe(255)
    expect(maskedRaster(source, [])).toBe(source)
    expect(source.data.every((v, i) => v === before[i])).toBe(true)
    expect(tracePlan(maskedRaster(source, [{ x: 0, y: 0, width: 720, height: 560 }]), 1).walls).toEqual([])
  })
  it('定位缺失开口、单线开口及悬空端点，手工修正和移除后不留下无关提示', () => {
    const source = raster()
    const stripped = maskedRaster(source, [{ x: 110, y: 30, width: 160, height: 20 }])
    const draft = tracePlan(stripped, 1)
    const gap = reviewMarks(draft).find(m => m.cause === 'gap')
    expect(gap).toMatchObject({ index: 0, ax: 110, ay: 40, bx: 270, by: 40 })
    expect(draft.walls[0].openings).toHaveLength(0)
    const single = maskedRaster(source, [{ x: 110, y: 35, width: 160, height: 15 }])
    const weak = tracePlan(single, 1)
    expect(reviewMarks(weak).some(m => m.cause === 'weakOpening' && m.index === 0)).toBe(true)
    expect(JSON.stringify(weak.walls)).not.toContain('cause')
    const removed = reviewMarks({ ...draft, walls: draft.walls.slice(1) })
    expect(removed.some(m => m.cause === 'gap')).toBe(false)
    expect(removed.some(m => m.cause === 'loose')).toBe(true)
    draft.walls[0].openings.push({ kind: 'window', offset: 70, width: 160 })
    expect(reviewMarks(draft).some(m => m.cause === 'gap')).toBe(false)
  })
  it('标出自动延长段并保留手工回退入口', () => {
    const source = raster()
    const cut = maskedRaster(source, [{ x: 560, y: 29, width: 130, height: 22 }])
    const draft = tracePlan(cut, 1)
    const extension = reviewMarks(draft).find(m => m.cause === 'extension')
    expect(extension).toMatchObject({ index: 0, ax: 560, ay: 40, bx: 680, by: 40 })
    draft.walls[0].bx = 560
    expect(reviewMarks(draft).some(m => m.cause === 'extension')).toBe(false)
    expect(checkDraft(draft.walls)).toContain('悬空')
  })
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
  it('本地家具图像识别能排除墙线并按尺寸分类沙发与双人床', () => {
    const img = raster()
    const { walls } = tracePlan(img, 1)
    const fill = (x: number, y: number, w: number, h: number) => {
      for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) {
        const i = (yy * img.width + xx) * 4
        img.data[i] = img.data[i + 1] = img.data[i + 2] = 60
      }
    }
    // 左房间绘制沙发轮廓（200 x 80 cm）
    fill(90, 120, 200, 80)
    // 右房间绘制双人床轮廓（190 x 170 cm）
    fill(420, 120, 190, 170)

    const detected = detectFurnitureBlobs(img, walls, 1)
    const types = detected.map(d => d.typeKey)
    expect(types).toContain('sofa')
    expect(types).toContain('bed')
  })
})
