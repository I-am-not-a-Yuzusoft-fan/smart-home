import { describe, it, expect } from 'vitest'
import { exampleRoom, roomCommand } from './roomCommand.ts'

describe('从零画房间的本地命令', () => {
  it.each([
    exampleRoom,
    '画一个长5米宽4米的房间，配置为客厅，在茶几上放一个灯',
    '新建客厅 500cm×400cm，放一个灯在茶几上',
    '画一个5x4m的客厅，茶几上有台灯',
  ])('保留桌面放置关系 %s', (text) => {
    expect(roomCommand(text)).toMatchObject({
      name: '客厅',
      kind: 'living',
      widthCm: 500,
      depthCm: 400,
      furniture: [
        { typeKey: 'table', name: '茶几' },
        { typeKey: 'desk_lamp', on: '茶几' },
      ],
    })
  })
  it.each(['画一个20平米的书房', '画一个20平方米的书房', '新建 20㎡ 书房'])('识别面积 %s', (text) => {
    expect(roomCommand(text)).toMatchObject({ areaM2: 20, kind: 'study', furniture: [] })
  })
  it.each([
    '不要画 20 平的卧室',
    '画个客厅',
    '画5x4米的客厅和卧室',
    '画一个5x4米有门的客厅',
    '画一个5x4米的卧室，放两张床',
    '打开书房灯',
  ])('不擅自猜测 %s', (text) => {
    expect(roomCommand(text)).toBeUndefined()
  })
})
