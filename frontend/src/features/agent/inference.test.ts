import { expect, it } from 'vitest'
import { inferInput } from './inference.ts'

it('每次外发只包含本次明确选择的内容，拒绝向文字模型传图片', () => {
  const target = {
    provider: 'deepseek',
    model: 'deepseek-flash',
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
