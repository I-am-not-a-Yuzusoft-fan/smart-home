import { describe, expect, it } from 'vitest'
import { revealSelection } from './reveal'

describe('把刚改动或绑定的物品露出聊天窗', () => {
  const stage = { left: 240, top: 50, right: 1040, bottom: 860 }
  const chat = { left: 520, top: 120, right: 920, bottom: 780 }
  const view = { x: 120, y: 90, scale: 0.7 }
  it('聊天遮住物品才平移，保持真实落点与缩放', () => {
    const item = { x: 230, y: 640 }
    const after = revealSelection(view, item, stage, chat)
    expect(stage.left + after.x + item.x * after.scale).toBe(chat.left - 86)
    expect(after.scale).toBe(view.scale)
    expect(item).toEqual({ x: 230, y: 640 })
    expect(revealSelection(after, item, stage, chat)).toBe(after)
    expect(revealSelection(view, item, stage)).toBe(view)
  })
  it('移动端卡片占满窗口时保持视角，屏幕边缘的物品可以回到视野内', () => {
    expect(revealSelection(view, { x: 200, y: 400 }, stage, stage)).toBe(view)
    const after = revealSelection(view, { x: -600, y: -20 }, stage)
    expect(after.x - 600 * after.scale).toBeGreaterThan(0)
    expect(after.y - 20 * after.scale).toBeGreaterThan(0)
  })
})
