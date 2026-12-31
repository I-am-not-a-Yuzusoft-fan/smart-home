type Point = { x: number; y: number }
type Size = { width: number; height: number }
const edge = 12
const gap = 14

export function mascotLayout(viewport: Size, live2d: boolean, position: Point | null) {
  const small = viewport.width < 640
  const scale = small ? 0.75 : 1
  const width = (live2d ? 160 : 96) * scale
  const height = (live2d ? 200 : 96) * scale
  const maxX = viewport.width - width - 16
  const maxY = viewport.height - height - 16
  // 窄屏首次显示时给画布底部工具栏留位置。拖动后按屏幕坐标定位。
  const x = Math.max(16, Math.min(position?.x ?? maxX, maxX))
  const y = Math.max(16, Math.min(position?.y ?? maxY - (small ? 128 : 0), maxY))

  const left = x
  const right = viewport.width - x - width
  const above = y
  const below = viewport.height - y - height
  const horizontal = Math.max(left, right) - edge
  const vertical = Math.max(above, below) - edge
  const beside = horizontal >= 360 + gap || (vertical < 300 + gap && horizontal > vertical)
  const side = beside ? (left >= right ? 'left' : 'right') : (above >= below ? 'top' : 'bottom')
  const panelWidth = Math.min(360, viewport.width - edge * 2, beside ? Math.max(296, horizontal - gap) : 360)
  const panelHeight = Math.min(520, viewport.height - edge * 2, beside ? 520 : Math.max(264, vertical - gap))
  // 小窗口放不下时允许弹窗与角色部分重叠，保证关闭按钮和输入框在屏内。
  const sideOffset = Math.min(gap, beside ? horizontal - panelWidth : vertical - panelHeight)

  // On short screens let the editor chat overlap the avatar. Reserving its
  // full height would leave only the confirmation buttons above the fold.
  const landscape = viewport.width >= 510 && viewport.height <= 465
  const chatWidth = Math.min(landscape ? 680 : 400, viewport.width - edge * 2)
  const chatHeight = Math.min(520, viewport.height - edge * 2)
  const chatOffset = Math.min(gap, beside ? horizontal - chatWidth : vertical - edge - chatHeight)

  const bubbleWidth = Math.min(220, viewport.width - edge * 2)
  const bubbleLeft = Math.max(edge, Math.min(x + width - bubbleWidth, viewport.width - bubbleWidth - edge))
  return {
    avatar: { left: x, top: y, width, height },
    panel: { side, sideOffset, chatOffset, chatWidth, collisionPadding: edge, width: panelWidth, height: panelHeight },
    bubble: {
      left: bubbleLeft - x,
      width: bubbleWidth,
      maxHeight: Math.min(136, Math.max(above, below) - gap - edge),
      ...(above >= below ? { bottom: height + gap } : { top: height + gap }),
    },
  } as const
}
