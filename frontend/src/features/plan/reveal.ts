type Box = { left: number; top: number; right: number; bottom: number }
type Point = { x: number; y: number }
type View = Point & { scale: number }

// Slide the camera the shortest distance needed to see an edit behind the
// floating chat. The plan, its hit geometry and the user's zoom are unchanged.
export function revealSelection(view: View, point: Point, stage: Box, chat?: Box): View {
  const x = stage.left + view.x + point.x * view.scale
  const y = stage.top + view.y + point.y * view.scale
  const gap = Math.min(86, (stage.right - stage.left) / 6)
  const left = stage.left + gap,
    right = stage.right - gap
  const top = stage.top + 82,
    bottom = stage.bottom - 100
  if (top > bottom || left >= right) return view
  const visibleX = Math.min(right, Math.max(left, x))
  const visibleY = Math.min(bottom, Math.max(top, y))
  const choices: Point[] = []
  const shift = (px: number, py: number) => {
    if (px >= left && px <= right && py >= top && py <= bottom) choices.push({ x: px - x, y: py - y })
  }
  if (
    !chat ||
    visibleX <= chat.left - gap ||
    visibleX >= chat.right + gap ||
    visibleY <= chat.top - 24 ||
    visibleY >= chat.bottom + 36
  )
    shift(visibleX, visibleY)
  else {
    shift(chat.left - gap, visibleY)
    shift(chat.right + gap, visibleY)
    shift(visibleX, chat.top - 24)
    shift(visibleX, chat.bottom + 36)
  }
  const best = choices.sort((a, b) => Math.hypot(a.x, a.y) - Math.hypot(b.x, b.y))[0]
  if (!best || (!best.x && !best.y)) return view
  return { ...view, x: view.x + best.x, y: view.y + best.y }
}
