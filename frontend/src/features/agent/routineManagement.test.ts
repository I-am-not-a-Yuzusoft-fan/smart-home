import { it, expect, describe } from 'vitest'
import type { Routine } from './client'
import { resolveRoutineManagement as resolve } from './routines'

const plan = { id: 'evening', title: '回家流程', paused: false, repeat: 'daily' } as Routine
const reading = { ...plan, id: 'reading', title: '晚间阅读' }
const tasks = [reading, plan]
describe('Dot 只在聊天中管理一项明确的既有任务', () => {
  it.each([
    '先暂停刚才的任务',
    '把刚才那个定时任务停一下',
    '帮我停用刚发布的计划',
    '取消刚才的任务',
    '暂停刚刚发布的那条任务',
  ])('明确指向发布回执 %s', (text) => {
    expect(resolve(text, tasks, plan.id)).toEqual({ op: 'pause', routine: plan })
  })
  it('只有明确的删除请求才能提议移除', () => {
    expect(resolve('帮我删掉刚才的任务', tasks, reading.id)).toEqual({ op: 'remove', routine: reading })
    expect(resolve('请删除回家流程', tasks, reading.id)).toEqual({ op: 'remove', routine: plan })
    expect(resolve('把「晚间阅读」任务移除', tasks, plan.id)).toEqual({ op: 'remove', routine: reading })
  })
  it('已暂停的任务可核对并恢复，不能连续暂停后又启用', () => {
    const paused = { ...plan, paused: true }
    expect(resolve('恢复之前的任务', [paused], plan.id)).toEqual({ op: 'resume', routine: paused })
    expect(resolve('暂停刚才的任务', [paused], plan.id)).toMatch(/已经暂停/)
    expect(resolve('恢复之前的任务', tasks, plan.id)).toMatch(/未暂停/)
  })
  it('同名、目标失效、未指定、多个目标不能按顺序选中', () => {
    const twin = { ...reading, id: 'another' }
    for (const result of [
      resolve('暂停晚间阅读任务', [...tasks, twin]),
      resolve('删除刚才的任务', [reading], plan.id),
      resolve('暂停任务', tasks, plan.id),
      resolve('删除回家流程和晚间阅读任务', tasks, plan.id),
    ]) {
      expect(typeof result).toBe('string')
    }
  })
  it.each([
    '删除刚才任务的第二步',
    '如果我暂停刚才的任务怎么办',
    '这条任务是不是已经暂停了？',
    '把设备关掉',
    '不要删除刚才的任务',
    '先暂停风扇',
    '我想知道怎么删除任务',
    '每天九点停止风扇的任务',
  ])('设备、单个步骤、疑问和否定不生成整条任务管理卡 %s', (text) => {
    expect(resolve(text, tasks, plan.id)).toBeUndefined()
  })
})
