import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import MijiaBindingDialog from '../../components/MijiaBindingDialog.tsx'
import { MIJIA_UNAVAILABLE } from './mijiaQr.ts'
import type { Item, Plan } from '../../api/client.ts'
import type { MijiaDiscovery } from './mijiaPlacement.ts'

// Only replace the portal, which renders outside of React's SSR root.
vi.mock('../../components/ui/dialog.tsx', () => {
  const content = ({ children }: { children?: ReactNode }) => children
  return {
    Dialog: content,
    DialogContent: content,
    DialogDescription: content,
    DialogHeader: content,
    DialogTitle: content,
  }
})

const item: Item = {
  id: 'lamp',
  typeKey: 'mijia_desk_lamp',
  kind: 'device',
  name: '米家台灯',
  x: 20,
  y: 40,
  rotation: 0,
  attrs: { binding: { model: 'test-model', deviceId: 'mock-private-device', ip: '192.0.2.5' } },
}
const discovery: MijiaDiscovery = {
  items: [],
  types: new Map(),
  plan: { rooms: [], walls: [], openings: [] } as unknown as Plan,
  scale: 1,
  busy: false,
  current: () => true,
  onComplete: vi.fn(),
}
const handlers = { onClose: vi.fn(), onBound: vi.fn(), onSave: vi.fn() }

afterEach(() => vi.restoreAllMocks())

describe('米家传输模式', () => {
  it.each([true, false])('禁用连接时只展示用途和部署原因，物品入口 %s', (fromItem) => {
    const http = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('禁用连接不允许发出请求'))
    const html = renderToStaticMarkup(
      <MijiaBindingDialog
        {...handlers}
        item={fromItem ? item : null}
        discovery={fromItem ? undefined : discovery}
        mijiaAvailable={false}
      />,
    )
    expect(html).toContain(MIJIA_UNAVAILABLE)
    expect(html).toContain('取消')
    expect(html).toContain('桌面')
    expect(html).not.toMatch(/获取二维码|手动填写|测试连接|保存绑定|mock-private-device|192\.0\.2\.5/)
    expect(http).not.toHaveBeenCalled()
  })
  it.each([true, undefined])('启用连接和旧会话保留手动获取二维码，开关值 %s', (flag) => {
    const html = renderToStaticMarkup(
      <MijiaBindingDialog {...handlers} item={null} discovery={discovery} mijiaAvailable={flag} />,
    )
    expect(html).toContain('获取二维码')
    expect(html).not.toContain(MIJIA_UNAVAILABLE)
    expect(html).not.toContain('手动填写')
  })
  it('关闭对话框时无残余绑定信息或控件', () => {
    expect(renderToStaticMarkup(<MijiaBindingDialog {...handlers} item={null} mijiaAvailable={false} />)).toBe('')
  })
})
