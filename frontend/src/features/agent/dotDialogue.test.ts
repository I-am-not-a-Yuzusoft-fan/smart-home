import { expect, it } from 'vitest'
import type { Dashboard } from './client'
import { timedReview, dialogueTurn, personalRequest, previewQuestions } from './dotDialogue'

it('私人备忘不会在单次预览中重发，回忆问题仍保留上下文', () => {
  expect(personalRequest('帮我记住备用钥匙放在玄关')).toBe(true)
  expect(personalRequest('明天早上七点提醒我吃饭')).toBe(true)
  expect(personalRequest('你还记得刚才的任务吗？')).toBe(false)
  expect(personalRequest('为什么刚才的提醒没设置成功？')).toBe(false)
})

it('只预览当前线程中本人可见的提问，超过四条仍逐条可核准', () => {
  const visible = Array.from({ length: 12 }, (_, i) => ({ user: true, text: '问题 ' + i }))
  const lines = [
    ...visible,
    { text: '回执', waitingRoutineId: 'r' },
    { user: true, text: '私有备注', sensitive: true },
    { user: true, text: '记住旧会话里未标记的个人备忘' },
    { user: true, text: '历史读数', privateRevision: 0 },
    { text: '模型回复' },
  ]
  const snapshot = previewQuestions(lines)
  lines.push({ user: true, text: '预览之后的新消息' })
  expect(snapshot).toEqual(visible.map((m) => m.text))
})

it('普通用户问题和答复末尾的勘误在外发前保留，长度按字符而非半个表情截断', () => {
  const question = '灯'.repeat(499) + '💡'
  const answer = '已'.repeat(993) + '操作失败请核对'
  expect(dialogueTurn(question + '多', answer + '余')).toBe('用户 ' + question + '\n助手 ' + answer)
})
it('模型仅给口头承诺时，以双方一致的时刻和可确定的目标出草稿，拒绝错时和歧义', () => {
  const home = {
    zone: 'Asia/Shanghai',
    now: '2026-01-01T00:00:00Z',
    tools: { enabled: true, inventory: true, dot: true, schedule: true },
    items: [
      { id: 'main', name: '客厅主灯', kind: 'device', room: '客厅', typeKey: 'ceiling_light', schedulable: true },
      { id: 'bed', name: '卧室主灯', kind: 'device', room: '卧室', typeKey: 'ceiling_light', schedulable: true },
    ],
  } as Dashboard
  const p = {
    tool: 'reply' as const,
    steps: 1,
    text: '已核对时间，尚未发布',
    plannedAt: '2026-12-31T23:07:42+08:00',
    clockReference: { date: '2026-12-31', minute: 1390, clock: '23:10' },
  }
  const input = '10分的时候关闭客厅主灯'
  expect(timedReview(input, p, home)).toMatchObject({
    repeat: 'once',
    date: '2026-12-31',
    actions: [{ itemId: 'main', minute: 1390, on: false }],
  })
  for (const s of [
    '灯关了没',
    '10分的时候关主灯',
    '10分钟后关闭客厅主灯',
    '10分的时候关闭客厅主灯和卧室主灯',
    '10分的时候提醒我关灯',
    '算了吧',
  ])
    expect(timedReview(s, p, home)).toBeUndefined()
  expect(timedReview(input, { ...p, clockReference: undefined }, home)).toBeUndefined()
  expect(timedReview(input, p, { ...home, tools: { ...home.tools, schedule: false } })?.date).toBe('2026-12-31')
  expect(timedReview(input, p, { ...home, tools: { ...home.tools, inventory: false } })).toBeUndefined()
})
