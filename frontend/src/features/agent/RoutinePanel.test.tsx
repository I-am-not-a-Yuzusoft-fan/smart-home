import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { RoutineList } from './RoutinePanel'
import type { Routine } from './client'

const once: Routine = {
  title: '睡前阅读',
  repeat: 'once',
  id: 'one',
  date: '2026-12-30',
  start: '2026-12-30',
  zone: 'Asia/Shanghai',
  actions: [
    { itemId: 'reading', minute: 1310, on: true },
    { itemId: 'reading', minute: 1320, on: false },
  ],
  targets: Array.from({ length: 2 }, () => ({ name: '夜读', type: 'desk_lamp', room: '书房' })),
  paused: false,
  lastDate: '2026-12-30',
  lastSlot: 1310,
  completed: 1,
}
const panel = (state: Partial<Routine>) =>
  renderToStaticMarkup(
    <RoutineList
      routines={[{ ...once, ...state }]}
      busy={false}
      onPause={vi.fn()}
      onDelete={vi.fn()}
      onRefresh={vi.fn()}
      onEdit={vi.fn()}
    />,
  )
describe('定时任务的执行回执', () => {
  it.each([
    ['missed', '已错过'],
    ['blocked', '已中止'],
    ['ok', '已完成'],
  ] as const)('单次任务结束后不能误导为仍会执行 %s', (status, label) => {
    const html = panel({ status, completed: status === 'ok' ? 2 : 1 })
    expect(html).toContain(label)
    expect(html).not.toMatch(/已发布|暂停任务|核对并恢复/)
    expect(html).toContain('另选日期')
    expect(html).toContain('删除任务')
  })
  it('单次结束前保留进度和暂停入口，未核对的结果不宣称成功', () => {
    expect(panel({ status: 'ok' })).toContain('进行中')
    expect(panel({ status: 'ok' })).toContain('暂停任务')
    expect(panel({ status: 'running' })).toContain('结果待核对')
    expect(panel({ status: 'running' })).not.toContain('另选日期')
  })
  it('周期任务错过一次仍处于发布状态，用户可暂停下一次', () => {
    const html = panel({ repeat: 'daily', status: 'missed', date: undefined })
    expect(html).toContain('已发布')
    expect(html).toContain('暂停任务')
    expect(html).toContain('错过时间')
    expect(html).not.toContain('另选日期')
  })
})
