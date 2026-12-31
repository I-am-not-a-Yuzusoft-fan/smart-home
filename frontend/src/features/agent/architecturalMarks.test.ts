import { describe, it, expect } from 'vitest'
import { tracePlan, checkDraft } from './trace'
import { recognize } from './vision'

// A separate scale ruler shares its first tick's x coordinate with the
// left wall. Thin annotation strokes also interrupt a real opening.
function drawing(
  options: { ticks?: boolean; warm?: boolean; cool?: boolean; annotation?: boolean; onlyPoint?: boolean } = {},
) {
  const { ticks = true, warm = true, cool = true, annotation = true, onlyPoint = false } = options
  const width = 640,
    height = 560
  const data = new Uint8ClampedArray(width * height * 4).fill(255)
  const wall = [35, 38, 43],
    white = [255, 255, 255],
    gray = [134, 134, 134]
  function fill(x: number, y: number, w: number, h: number, color: number[]) {
    for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) data.set(color, 4 * (yy * width + xx))
  }
  fill(33, 33, 574, 14, wall)
  fill(33, 33, 14, 414, wall)
  fill(593, 33, 14, 414, wall)
  fill(33, 433, 574, 14, wall)
  fill(146, 33, 90, 14, white)
  fill(146, 39, 90, 3, warm ? [190, 126, 52] : gray)
  fill(593, 155, 14, 156, white)
  fill(597, 155, 6, 156, cool ? [48, 150, 212] : gray)
  if (annotation) fill(599, 224, 2, 19, wall)
  if (onlyPoint) fill(598, 174, 1, 1, [0, 100, 220])
  if (ticks) {
    fill(40, 526, 160, 3, wall)
    fill(38, 518, 4, 18, wall)
    fill(198, 518, 4, 18, wall)
  }
  return { data, width, height }
}
describe('工程图注记和开口证据', () => {
  it.each([70, 100, 130, 160])('阈值 %i 不把标尺刻度接入墙体，不被单线尺寸文字拆开门窗', (cutoff) => {
    const trace = tracePlan(drawing(), 1, cutoff)
    expect(checkDraft(trace.walls)).toBe('')
    expect(trace.walls).toHaveLength(4)
    expect(trace.walls.flatMap((w) => w.openings)).toEqual([
      { kind: 'door', offset: 106, width: 90 },
      { kind: 'window', offset: 115, width: 156 },
    ])
  })
  it('主图与带标注副本应交付相同的闭环和门窗', () => {
    const original = recognize(drawing({ ticks: false, annotation: false }), 560)
    const copy = recognize(drawing(), 560)
    expect(copy.walls).toEqual(original.walls)
    expect(copy.support).toBeGreaterThanOrEqual(2)
    expect(copy.walls.flatMap((w) => w.openings.map((o) => o.kind))).toEqual(['door', 'window'])
  })
  it('单独的颜色、一个杂色点或黑白平行线不提供双色图例证据', () => {
    for (const opt of [{ warm: false, cool: false }, { cool: false, onlyPoint: true }, { warm: false }]) {
      const walls = tracePlan(drawing(opt), 1).walls
      expect(walls.flatMap((w) => w.openings.map((o) => o.kind))).toEqual(['window', 'window'])
    }
  })
})
it('同一直线上有薄墙和厚墙，保留薄墙两侧的门框', () => {
  const image = drawing({ ticks: false })
  // Narrow one side of the door from a 14-pixel facade to an 8-pixel
  // partition, keeping the original centre and openings.
  for (let y = 33; y < 47; y++) {
    if (y >= 36 && y < 44) continue
    const p = (y * image.width + 47) * 4
    image.data.fill(255, p, p + 99 * 4)
  }
  const { walls } = tracePlan(image, 1)
  expect(checkDraft(walls)).toBe('')
  expect(walls.flatMap((w) => w.openings.map((o) => o.kind))).toEqual(['door', 'window'])
})
it('多个阈值证据一致时不奖励单档灰度误切出的额外窗口', () => {
  const image = drawing({ annotation: false })
  // A medium grey dimension glyph crosses the side of the blue stroke.
  for (let y = 220; y < 242; y++)
    for (let x = 595; x < 597; x++) {
      image.data.set([149, 149, 149], (y * image.width + x) * 4)
    }
  const result = recognize(image, 560)
  expect(result.support).toBeGreaterThanOrEqual(3)
  expect(result.walls.flatMap((w) => w.openings.map((o) => o.kind))).toEqual(['door', 'window'])
})
