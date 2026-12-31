import { describe, it, expect } from 'vitest'
import { readBundle, combine } from './importDraft'
import { partitionImport } from './importMaterials'
import type { ItemType } from '../../api/client'

const table = { name: '茶几', typeKey: 'table', x: 115, y: 145, rotation: 0 }
const lamp = { name: '米家智能台灯', typeKey: 'mijia_desk_lamp', x: 128, y: 200, rotation: 0 }
const sensor = { name: '门口温湿度', typeKey: 'mijia_sensor_th', x: 800, y: 50, rotation: 0 }
const legacy = (items: unknown[], walls: unknown[] = []) =>
  combine(3, readBundle(JSON.stringify({ version: 1, items, walls }))).draft

describe('导入旧家庭的家具清单', () => {
  it('普通物品按原清单导入。设备身份字段不能进入草稿或扫码卡片', () => {
    const input = legacy([
      table,
      { ...lamp, itemId: 'stale-id', deviceId: 'untrusted', attrs: { binding: { token: 'do-not-import' } } },
      sensor,
    ])
    const batch = partitionImport(input, [], [])
    expect(batch.draft).toMatchObject({ append: true, items: [table] })
    expect(batch.scans).toHaveLength(2)
    expect(batch.scans[0]).toMatchObject({ title: lamp.name, typeKey: lamp.typeKey, point: { x: 128, y: 200 } })
    expect(batch.scans[1]).toMatchObject({ typeKey: sensor.typeKey, point: { x: 800, y: 50 } })
    expect(JSON.stringify(batch)).not.toMatch(/stale-id|untrusted|do-not-import|itemId|deviceId/)
    expect(input.items).toHaveLength(3)
  })
  it('纯真机清单不发空草稿，保留待绑定卡。已有同名项不会被替换', () => {
    const batch = partitionImport(legacy([lamp, sensor]), [], [{ name: lamp.name }])
    expect(batch.draft).toBeUndefined()
    expect(batch.scans.map((s) => s.title)).toEqual([sensor.name])
    expect(batch.existing).toBe(1)
  })
  it('落点越界时仍须选真实位置，通用扫码入口不指定设备型号', () => {
    const { scans } = partitionImport(
      legacy([
        { ...lamp, typeKey: 'mijia', x: -1 },
        { ...sensor, y: 5001 },
      ]),
      [],
      [],
    )
    expect(scans).toHaveLength(2)
    expect(scans[0].typeKey).toBeUndefined()
    for (const s of scans) expect(s.point).toBeUndefined()
  })
  it('不删除墙体，不重新命名普通灯或把未知素材猜成绑定结果', () => {
    const ordinary = { ...lamp, typeKey: 'desk_lamp' }
    const other = { ...table, typeKey: 'test_unknown' }
    const calls = legacy(
      [lamp],
      [
        { ax: 0, ay: 0, bx: 400, by: 0 },
        { ax: 400, ay: 0, bx: 400, by: 400 },
        { ax: 400, ay: 400, bx: 0, by: 400 },
        { ax: 0, ay: 400, bx: 0, by: 0 },
      ],
    )
    expect(partitionImport(calls, [], []).draft).toMatchObject({ items: [], walls: calls.walls })
    expect(partitionImport(legacy([ordinary, other]), [], []).draft?.items).toEqual([ordinary, other])
  })
  it('家庭自定义的米家类型也走扫码。只允许注册类别预选，无权创建原始驱动', () => {
    const custom = { ...lamp, typeKey: 'customLamp' }
    const { draft, scans } = partitionImport(
      legacy([custom]),
      [{ key: custom.typeKey, driver: 'mijia-lan' } as unknown as ItemType],
      [],
    )
    expect(draft).toBeUndefined()
    expect(scans[0]?.typeKey).toBeUndefined()
  })
})
