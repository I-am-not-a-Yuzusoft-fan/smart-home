import { describe, expect, it } from 'vitest'
import { mascotLayout } from './layout.ts'

const desktop = { width: 1440, height: 900 }

describe('管家与对话框位置', () => {
  it('首次载入保持角色原尺寸，靠右下角显示', () => {
    expect(mascotLayout(desktop, true, null).avatar).toEqual({ left: 1264, top: 684, width: 160, height: 200 })
    expect(mascotLayout(desktop, false, null).avatar).toEqual({ left: 1328, top: 788, width: 96, height: 96 })
  })

  it('弹窗选择有空间的一侧，不改变拖动位置', () => {
    for (const [x, side] of [[340, 'right'], [920, 'left']] as const) {
      const { avatar, panel } = mascotLayout(desktop, true, { x, y: 223 })
      expect(avatar).toEqual({ left: x, top: 223, width: 160, height: 200 })
      expect(panel.side).toBe(side)
    }
  })

  it('短屏中央打开时，完整显示弹窗且角色留在原处', () => {
    const { avatar, panel } = mascotLayout({ width: 640, height: 376 }, true, { x: 240, y: 88 })
    expect(avatar).toEqual({ left: 240, top: 88, width: 160, height: 200 })
    expect(panel.side).toBe('left')
    expect(avatar.left - panel.sideOffset - panel.width).toBeGreaterThanOrEqual(panel.collisionPadding)
    expect(panel.height + 2 * panel.collisionPadding).toBeLessThanOrEqual(376)
  })

  it('窗口缩小时角色仍在屏内，窄屏弹窗优先沿竖向展开', () => {
    const phone = { width: 390, height: 844 }
    const { avatar, panel } = mascotLayout(phone, true, { x: 920, y: 812 })
    expect(avatar).toEqual({ left: 254, top: 678, width: 120, height: 150 })
    expect(panel.side).toBe('top')
    expect(mascotLayout(phone, false, { x: -120, y: -10 }).panel.side).toBe('bottom')
  })
})
