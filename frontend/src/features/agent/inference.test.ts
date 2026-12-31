import { selectModelVersion } from '../../api/client.ts'
import { editorContext } from './editorContext.ts'
import { expect, it } from 'vitest'
import { inferInput } from './inference.ts'

it('每次外发只包含本次明确选择的内容，拒绝向文字模型传图片', () => {
  const target = {
    provider: 'deepseek',
    model: 'deepseek-v4-pro',
    personal: true,
    configured: true,
    vision: false,
  } as const
  const data = { prompt: '检查错位', mode: 'agent' as const, history: ['私人对话'], image: '保密图片', target }
  const result = inferInput(data, {})
  expect(JSON.stringify(result)).not.toMatch(/私人|保密/)
  expect(result.inventory).toBe(false)
  expect(result.memory).toBe(false)
  expect(result.consent).toBe(true)
  expect(() => inferInput(data, { image: true })).toThrow()
  const approved = inferInput(
    { ...data, target: { ...target, vision: true, provider: 'openai', model: 'gpt-4.1-mini' } },
    { image: true, history: true },
  )
  expect(approved.image).toBe(data.image)
  expect(approved.history).toEqual(data.history)
})

it('户型共享只导出几何和选中项，未授权时不附带画布、物品或状态', () => {
  const selected = {
    id: 'private-item',
    name: '选中灯',
    kind: 'device' as const,
    typeKey: 'lamp',
    x: 70,
    y: 75,
    rotation: 0,
    attrs: { secret: 'private-binding' },
  }
  const scene = {
    items: [selected],
    selected,
    types: [],
    plan: {
      version: 1,
      corners: [],
      openings: [],
      openWalls: 0,
      openWallIds: [],
      staleRooms: [],
      underlay: null,
      rooms: [{ name: '房间', areaM2: 3, hash: 'private-room', ring: [{ x: 1, y: 2 }] }],
      walls: [
        {
          id: 'private-wall',
          ax: 0,
          ay: 0,
          bx: 200,
          by: 0,
          thickness: 12,
          arcExtent: 0,
          aId: 'private-A',
          bId: 'private-B',
        },
      ],
    },
  }
  expect(editorContext(scene, false).items).toBeUndefined()
  const canvas = editorContext(scene, true)
  expect(canvas.items?.[0].selected).toBe(true)
  expect(JSON.stringify(canvas)).not.toContain('private')
  const data = {
    canvas,
    history: [],
    mode: 'agent' as const,
    prompt: '它在哪里',
    target: { provider: 'openai' as const, model: 'gpt-4.1', configured: true, personal: true, vision: true },
  }
  expect(inferInput(data, {}).canvas).toBeUndefined()
  expect(inferInput(data, { canvas: true }).inventory).toBe(false)
  expect(inferInput(data, { canvas: true }).canvas?.items?.[0].name).toBe('选中灯')
})

it('同一密钥下切换模型版本时重新检查视觉能力，文字版不携带图片', () => {
  const stored = {
    provider: 'deepseek', model: 'deepseek-v4-pro', configured: true, personal: true,
    vision: false, visionModels: ['deepseek-flash'],
  } as const
  const flash = selectModelVersion({ ...stored, visionModels: [...stored.visionModels] }, 'deepseek-flash')
  const pro = selectModelVersion(flash, 'deepseek-v4-pro')
  const data = { mode: 'agent' as const, prompt: '识别', image: 'synthetic', target: flash, history: [] }
  expect(flash.vision).toBe(true)
  expect(inferInput(data, {}).image).toBeUndefined()
  expect(inferInput(data, { image: true }).image).toBe('synthetic')
  expect(pro.vision).toBe(false)
  expect(() => inferInput({ ...data, target: pro }, { image: true })).toThrow()
  expect(selectModelVersion({ ...flash, visionModels: undefined }, pro.model).vision).toBe(false)
})
