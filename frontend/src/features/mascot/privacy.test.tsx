import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { mascotLayout } from './layout.ts'
import { parsePermissions } from './approval.ts'
import ButlerPanel from './ButlerPanel.tsx'
import ExternalReview from './ExternalReview.tsx'

// 在 Node 下保留真实的管家内容，跳过依赖浏览器的弹层定位与挂载。
vi.mock('../../components/ui/popover.tsx', () => ({
  PopoverContent: ({ children }: { children: ReactNode }) => children,
}))

function renderPanel(restricted: boolean, userId?: string) {
  const panel = mascotLayout({ width: 390, height: 844 }, false, null).panel
  return renderToStaticMarkup(<ButlerPanel open restricted={restricted} userId={userId}
    layout={panel} onClose={vi.fn()} onMascotEvent={vi.fn()} pack={null}
    onImportFolder={vi.fn()} onClearPack={vi.fn()} />)
}

describe('管家外发边界', () => {
  const question = '把书房灯调到 30%'
  const local = { allowExternalLLM: false, forceFallback: true }
  it('仅匹配的本次授权可以外发，下一句、同句重发或内容改变均默认本地', () => {
    expect(parsePermissions(true, question)).toEqual(local)
    expect(parsePermissions(true, question, question)).toEqual({ allowExternalLLM: true, forceFallback: false })
    expect(parsePermissions(true, question + '，再打开台灯', question)).toEqual(local)
    expect(parsePermissions(true, question)).toEqual(local)
    expect(parsePermissions(true, '', '')).toEqual(local)
  })
  it('澄清设备和受限成员不能外发，即使提供了相同的预览文本', () => {
    expect(parsePermissions(true, question, question, 'lamp')).toEqual(local)
    expect(parsePermissions(false, question, question)).toEqual(local)
  })
  it('预览展示提问和全部外发字段，提示名称泄露风险，初始未授权', () => {
    const html = renderToStaticMarkup(<ExternalReview question={question} onCancel={vi.fn()} onConfirm={vi.fn()} />)
    for (const field of [question, '名称、类型、房间名和临时代号', '姓名、门牌号', '其他设备', '仅允许本次']) {
      expect(html).toContain(field)
    }
    expect(html).not.toContain('checked=')
    expect(html).toMatch(/disabled=""[^>]*>确认外发/)
  })
  it('受限账号或身份缺失时仍能本地提问，无模型配置、外发、测速入口', () => {
    for (const html of [renderPanel(true, 'member'), renderPanel(false)]) {
      expect(html).toContain('仅本地解析')
      expect(html).toContain('发送指令')
      expect(html).not.toMatch(/模型密钥|全程 AI|模型版本|测速|外发预览|确认外发/)
    }
  })
  it('正常账号恢复会话前锁定输入，不显示过期的外发授权或预览', () => {
    const html = renderPanel(false, 'member')
    // Static render precedes the session request. check_household_chat.py
    // tests the resolved default, preview, opt-in and cancellation in Edge.
    expect(html).toContain('正在恢复本次对话')
    expect(html).toContain('模型密钥')
    expect(html).not.toMatch(/测速|发送指令|外发预览|确认外发|checked=/)
  })
})
