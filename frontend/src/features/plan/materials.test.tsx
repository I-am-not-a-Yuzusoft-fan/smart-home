import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { Item, ItemType, Plan } from '../../api/client'
import ItemSidebar from '../../components/ItemSidebar'
import { DEFAULT_CANVAS_THEME } from '../../lib/useCanvasTheme'
import { editorContext } from '../agent/editorContext'
import { isDirectMaterial, planMaterials } from './materials'

const types: ItemType[] = [
  { key: 'desk_lamp', name: '智能台灯', driver: 'simulator' },
  { key: 'desk', name: '书桌' },
  { key: 'sensor_th', name: '温湿度计', driver: 'simulator' },
  { key: 'homekit_desk_lamp', name: 'HomeKit 台灯', driver: 'homekit-lan' },
  { key: 'mijia', name: '重复入口' },
  { key: 'mijia_desk_lamp', name: '米家智能台灯', driver: 'mijia-lan' },
  { key: 'mijia_sensor_th', name: '米家温湿度传感器' },
  { key: 'mijia_sensor_lux', name: '米家照度计' },
  { key: 'mijia_sensor_pir', name: '米家人体传感器' },
  { key: 'mijia_door_sensor', name: '米家门窗传感器' },
  { key: 'next_mi_model', name: '另一个驱动型号', driver: 'mijia-lan' },
].map(
  (t): ItemType => ({
    ...t,
    defaultWidth: 24,
    defaultDepth: 24,
    kind: t.key === 'desk' ? 'furniture' : 'device',
    mount: 'floor',
    capabilities: [],
    capabilitiesVersion: 1,
  }),
)

const items: Item[] = [
  {
    id: 'old',
    name: '已放置的阅读灯',
    kind: 'device',
    typeKey: 'mijia_desk_lamp',
    x: 40,
    y: 40,
    rotation: 0,
    attrs: {},
  },
  {
    id: 'sensor',
    name: '卧室传感器',
    kind: 'device',
    typeKey: 'mijia_sensor_th',
    x: 80,
    y: 60,
    rotation: 0,
    attrs: {},
  },
]
const plan: Plan = {
  rooms: [],
  walls: [],
  openings: [],
  corners: [],
  openWalls: 0,
  openWallIds: [],
  staleRooms: [],
  underlay: null,
  version: 1,
}
const directKeys = ['desk_lamp', 'desk', 'sensor_th', 'homekit_desk_lamp']

describe('素材与已放置实例分离', () => {
  it.each([
    [true, false],
    [false, false],
    [true, true],
  ])('独立的扫码入口和已放置列表，管理员 %s，同步中 %s', (admin, busy) => {
    const html = renderToStaticMarkup(
      <ItemSidebar
        theme={DEFAULT_CANVAS_THEME}
        types={types}
        items={items}
        rooms={[]}
        filters={{ room: '', kind: '', q: '' }}
        selectedItemId={null}
        materialBusy={busy}
        onDiscoverMijia={admin ? vi.fn() : undefined}
        onPreview={() => false}
        onDropType={vi.fn()}
        onFiltersChange={vi.fn()}
        onSelectItem={vi.fn()}
        onPlace={vi.fn()}
        onCancelDrag={vi.fn()}
      />,
    )
    const keys = Array.from(html.matchAll(/data-material="([^"]+)"/g), (match) => match[1])
    expect(keys).toEqual(admin ? ['mijia', ...directKeys] : directKeys)
    const [palette, placed] = html.split('已放置物品')
    const buttons = palette.match(/<button[^>]*data-material=[^>]*>/g) ?? []
    expect(buttons.filter((tag) => tag.includes('disabled=""'))).toHaveLength(busy ? keys.length : 0)
    expect(palette).not.toMatch(/米家智能台灯|米家温湿度传感器|另一个驱动型号/)
    expect(palette).toContain('>' + keys.length + '<')
    expect(placed).toContain('已放置的阅读灯')
    expect(placed).toContain('卧室传感器')
  })

  it('扫码入口无预设家具类型，缺驱动的旧台灯仍不可复制为素材', () => {
    const scan = planMaterials([], true)
    expect(scan).toEqual([{ action: 'scan', key: 'mijia', name: '米家智能设备' }])
    expect(planMaterials([], false)).toEqual([])
    expect(isDirectMaterial({ ...types[0], key: 'mijia_desk_lamp', driver: undefined })).toBe(false)
    expect(isDirectMaterial({ ...types[0], key: 'mijia_custom' })).toBe(true)
  })

  it('助手可添加清单与素材一致，真实实例保留类型和绑定信息', () => {
    const ctx = editorContext({ plan, items, types, selected: items[0] }, true)
    expect(ctx.catalog?.map((t) => t.key)).toEqual(directKeys)
    expect(ctx.items).toMatchObject([
      { key: 'mijia_desk_lamp', type: '米家智能台灯', link: 'unpaired', selected: true, width: 24 },
      { key: 'mijia_sensor_th', link: 'identity' },
    ])
  })

  it('带凭据的旧实例和仅可见绑定标志的实例都只传递关联状态', () => {
    const binding = { deviceId: 'private-id', ip: '192.168.1.32', model: 'private-model' }
    const lamps = [{ binding }, { bound: true }, {}].map((attrs, i) => ({ ...items[0], id: String(i), attrs }))
    const ctx = editorContext({ plan, items: lamps, types: [] }, true)
    expect(ctx.items?.map((i) => i.link)).toEqual(['paired', 'paired', 'unpaired'])
    expect(JSON.stringify(ctx)).not.toMatch(/private-id|192\.168|private-model/)
    expect(editorContext({ plan, items: lamps, types }, false)).toMatchObject({ catalog: undefined, items: undefined })
  })
})
