import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ButlerParseResult } from '../../api/client'
import { fetchApi, startPlanSession } from '../../api/planSession'
import { useLiveStore } from '../../store/liveState'
import type { AssistantScope } from './AgentProvider'
import { editorTurn, type Offer } from './editorTurn'
import { checkedReceipt } from './client'
import type { CanvasEdit } from './editorActions'
import { decodeFocus, endControlFocus, liveFocus, type WorkFocus } from './workMemory'

const power = { key: 'on', type: 'bool', name: '电源', writable: true }
const brightness = {
  key: 'brightness',
  type: 'number',
  unit: '%',
  name: '亮度',
  min: 0,
  max: 100,
  step: 1,
  writable: true,
}
const scope = {
  user: { role: 'admin', id: 'user', householdId: 'home', accessRevision: 'access' },
  canEdit: true,
  version: 1,
  onApplied: vi.fn(),
  selected: { id: 'other' },
  items: [
    {
      id: 'air',
      name: '空气净化器',
      typeKey: 'purifier',
      kind: 'device',
      roomName: '书房',
      rotation: 0,
      x: 100,
      y: 200,
    },
    { id: 'desk', name: '书桌', typeKey: 'desk', kind: 'furniture', roomName: '书房', rotation: 0, x: 250, y: 200 },
    {
      id: 'lamp',
      name: '书房台灯',
      typeKey: 'desk_lamp',
      kind: 'device',
      roomName: '书房',
      rotation: 0,
      x: 240,
      y: 200,
    },
    {
      id: 'other',
      name: '客厅台灯',
      typeKey: 'desk_lamp',
      kind: 'device',
      roomName: '客厅',
      rotation: 0,
      x: 620,
      y: 200,
    },
  ],
  types: [
    { key: 'purifier', name: '空气净化器', capabilities: [power], mount: 'floor' },
    { key: 'desk', name: '书桌', capabilities: [], mount: 'floor', defaultWidth: 140, defaultDepth: 70 },
    { key: 'desk_lamp', name: '智能台灯', capabilities: [power, brightness], mount: 'floor' },
  ],
  plan: {
    walls: [],
    openings: [],
    rooms: [
      { hash: 's', name: '书房' },
      { hash: 'l', name: '客厅' },
    ],
  },
} as unknown as AssistantScope

const control = (item: number, capability: string, value: boolean | number): CanvasEdit => ({
  op: 'control',
  item,
  capability,
  value,
})
const response = (reply: string, edit?: CanvasEdit): ButlerParseResult => ({
  reply,
  edit,
  status: 'answer',
  source: 'deepseek',
  actions: [],
  intent: { room: '', device: '', action: '' },
  highRisk: false,
  emotion: '中性',
})
const moved: WorkFocus = {
  id: 'air',
  selection: 'air',
  place: { phase: 'applied', anchorId: 'desk', relation: 'left' },
}
function dialog(initial?: WorkFocus) {
  const send = vi.fn<Parameters<typeof editorTurn>[0]['send']>().mockResolvedValue(response('你要调整的是哪台设备？'))
  let focus = liveFocus(initial)
  let pending: Offer
  let selected = initial?.selection ? scope.items.find((i) => i.id === initial.selection) : scope.selected
  const select = (id: string) => {
    selected = scope.items.find((i) => i.id === id)
  }
  let task: AbortController | undefined
  const ask = (text: string, session = 'one') => {
    // ButlerPanel ends the previous request before starting the next one.
    task?.abort()
    task = new AbortController()
    return editorTurn({
      text,
      scope: {
        ...scope,
        selected,
        // PlanPage selects the subject of a successful move before the next turn.
        onApplied: async (_uncertain, _moved, focusId) => {
          if (focusId) select(focusId)
        },
      },
      session,
      signal: task.signal,
      history: [],
      send,
      focus,
      remember: (next) => {
        focus = next
      },
      pending,
      propose: (next) => {
        pending = next
      },
      saving: vi.fn(),
    })
  }
  return {
    ask,
    send,
    select,
    endTopic: () => {
      focus = endControlFocus(focus)
    },
  }
}

const ts = '2026-05-01T12:00:00Z'
function readings(level = 50, source = 'device') {
  useLiveStore.setState({
    connected: true,
    states: {
      'lamp:brightness': { itemId: 'lamp', capabilityKey: 'brightness', value: level, ts, source },
      'lamp:on': { itemId: 'lamp', capabilityKey: 'on', value: false, ts, source },
      'other:brightness': { itemId: 'other', capabilityKey: 'brightness', value: 78, ts, source },
      'air:on': { itemId: 'air', capabilityKey: 'on', value: false, ts, source },
      'other:on': { itemId: 'other', capabilityKey: 'on', value: false, ts, source },
    },
  })
}
let end: () => void
const http = vi.fn(
  async (_url: string, _init: RequestInit) => new Response('{}', { headers: { 'X-Plan-Revision': 'v1' } }),
)
beforeEach(async () => {
  vi.stubGlobal('fetch', http)
  end = startPlanSession(vi.fn(), vi.fn())
  await fetchApi('/api/plan', {})
  http.mockClear()
  readings()
})
afterEach(() => {
  end()
  useLiveStore.getState().reset()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('画布控制对话', () => {
  it('更晚的推送优先于较早回执，设备与能力也必须和刚刚确认的相符', () => {
    const observation = {
      itemId: 'lamp',
      capabilityKey: 'brightness',
      value: 25,
      source: 'manual' as const,
      updatedAt: '2026-05-01T12:00:01.123455Z',
    }
    const receipt = { requestId: 'step', status: 'ok' as const, verified: 'simulator' as const, value: 25, observation }
    const apply = (obs: typeof observation) =>
      checkedReceipt({ ...receipt, observation: obs }, 'step', 25, 'lamp', 'brightness')
    expect(() => apply({ ...observation, itemId: 'other' })).toThrow()
    expect(() => apply({ ...observation, capabilityKey: 'volume' })).toThrow()
    expect(() => apply({ ...observation, value: 50 })).toThrow()
    expect(() => apply({ ...observation, updatedAt: '无时间' })).toThrow()
    const live = useLiveStore.getState()
    expect(live.states['lamp:brightness'].value).toBe(50)
    live.reconcileItemStates('lamp', [{ ...observation, value: 80, updatedAt: '2026-05-01T12:00:01.123456Z' }])
    expect(apply(observation)).toContain('核对')
    expect(useLiveStore.getState().states['lamp:brightness'].value).toBe(80)
    expect(useLiveStore.getState().states['other:brightness'].value).toBe(78)
    expect(http).not.toHaveBeenCalled()
  })
  it.each([
    '今晚九点把书房台灯打开',
    '周末把空气净化器打开',
    '书房台灯 19:30 开启',
    '10分的时候把书房台灯打开',
    '再过半小时把书房台灯打开',
    '今晚九点把书房台灯亮度减半',
    '回家时把书房台灯打开',
  ])('延后的控制不能因模型建议或普通回复变成即时卡 %s', async (text) => {
    const d = dialog(moved)
    const step = text.includes('减半')
      ? control(3, 'brightness', 25)
      : control(text.includes('净化器') ? 1 : 3, 'on', true)
    d.send.mockResolvedValueOnce(response('请确认执行时间。')).mockResolvedValueOnce(response('', step))
    expect(await d.ask(text)).not.toHaveProperty('review')
    expect(await d.ask(text)).not.toHaveProperty('review')
    expect(http).not.toHaveBeenCalled()
  })

  it('服务端明确拒绝的 1% 不会自动改为 50%，也不会留下可口头同意的提案', async () => {
    readings(80)
    const d = dialog()
    const feedback = '建议的数值未能核实，请重新说明。'
    d.send.mockResolvedValueOnce({ ...response(feedback), controlBlocked: true })
    expect(await d.ask('书房台灯亮度调到一半')).toMatchObject({ notice: feedback })
    d.send.mockResolvedValue(response('', control(3, 'brightness', 50)))
    expect(await d.ask('对')).not.toHaveProperty('review')
    expect(await d.ask('把书房台灯亮度调到一半')).toMatchObject({
      review: { details: expect.stringContaining('80% → 50%') },
    })
    expect(http).not.toHaveBeenCalled()
  })

  it.each(['开启', '把空气净化器打开', '把书房台灯亮度调到 75%'])('拒绝标记优先于残留的编辑字段 %s', async (text) => {
    const d = dialog(moved)
    const step = text.includes('75%') ? control(3, 'brightness', 75) : control(1, 'on', true)
    d.send.mockResolvedValue({ ...response('未执行。', step), controlBlocked: true })
    expect(await d.ask(text)).not.toHaveProperty('review')
    expect(http).not.toHaveBeenCalled()
  })

  it('从上轮查过的书房台灯换选客厅台灯，短句先消歧，明确点名后仍可操作', async () => {
    const d = dialog()
    d.select('lamp')
    await d.ask('书房台灯亮度多少')
    d.select('other')
    d.send.mockResolvedValueOnce(response('', control(3, 'on', true)))
    expect(await d.ask('开启')).toMatchObject({ notice: expect.stringMatching(/选中|哪台|房间/) })
    expect(await d.ask('对')).not.toHaveProperty('review')
    d.send.mockResolvedValue(response('', control(4, 'on', true)))
    expect(await d.ask('开启客厅台灯')).toMatchObject({ review: { details: expect.stringContaining('客厅台灯') } })
    expect(http).not.toHaveBeenCalled()
  })

  it('重载的布局记忆可以继续定位，不能自行提供开关目标', async () => {
    const restored = decodeFocus(JSON.parse(JSON.stringify(moved)))
    expect(restored?.place).toEqual(moved.place)
    const d = dialog(restored)
    d.send.mockResolvedValue(response('', control(1, 'on', true)))
    expect(await d.ask('开启')).not.toHaveProperty('review')
    expect(await d.ask('开启书房的空气净化器')).toHaveProperty('review')
    expect(http).not.toHaveBeenCalled()
  })

  it.each([
    ['开启', control(3, 'on', true)],
    ['把它的亮度调整到 30%', control(3, 'brightness', 30)],
    ['再调亮一点', control(3, 'brightness', 60)],
    ['调到最暗', control(3, 'brightness', 0)],
  ] as const)('只读检查或切离助手后，不按上一台设备生成卡片 %s', async (text, suggestion) => {
    const d = dialog()
    await d.ask('书房台灯现在的亮度是多少')
    d.endTopic()
    d.send.mockResolvedValue(response('', suggestion))
    expect(await d.ask(text)).not.toHaveProperty('review')
    d.send.mockResolvedValue(response('', control(3, 'on', true)))
    expect(await d.ask('开启书房台灯')).toMatchObject({ review: { details: expect.stringContaining('书房台灯') } })
    expect(http).not.toHaveBeenCalled()
  })

  it('口语调节允许模型建议增量，仍须沿用本轮设备', async () => {
    const d = dialog()
    await d.ask('书房台灯亮度多少')
    d.send.mockResolvedValueOnce(response('', control(4, 'brightness', 85)))
    expect(await d.ask('再调亮一点')).not.toHaveProperty('review')
    await d.ask('书房台灯亮度多少')
    d.send.mockResolvedValueOnce(response('', control(3, 'brightness', 60)))
    expect(await d.ask('再调亮一点')).toMatchObject({ review: { details: expect.stringMatching(/书房台灯.*60%/) } })
    expect(http).not.toHaveBeenCalled()
  })

  it('焦点终止后，即使还有内存中的亮度问题，“对”也不能打开确认卡', async () => {
    const d = dialog()
    await d.ask('书房台灯亮度多少')
    expect(await d.ask('调到一半')).toMatchObject({ notice: expect.stringMatching(/25%/) })
    d.endTopic()
    expect(await d.ask('对')).not.toHaveProperty('review')
    expect(await d.ask('开启')).not.toHaveProperty('review')
    expect(http).not.toHaveBeenCalled()
  })

  it('长时间停留在同一窗口或系统时钟回拨，短句需要重新指明对象', async () => {
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now')
    for (const age of [300_000, -1]) {
      clock.mockReturnValue(now)
      const d = dialog()
      await d.ask('书房台灯亮度多少')
      clock.mockReturnValue(now + age)
      d.send.mockResolvedValue(response('', control(3, 'on', true)))
      expect(await d.ask('开启')).not.toHaveProperty('review')
      expect(await d.ask('打开书房台灯')).toHaveProperty('review')
    }
    expect(http).not.toHaveBeenCalled()
  })

  it('未找到用户点名的设备时保留正常追问，模型不能把旧目标填进来', async () => {
    const d = dialog(moved)
    const question = '没有找到新风机。它在哪个房间？'
    d.send.mockResolvedValueOnce(response(question)).mockResolvedValueOnce(response('', control(1, 'on', true)))
    expect(await d.ask('打开地下室的新风机')).toMatchObject({ answer: { reply: question } })
    expect(await d.ask('打开地下室的新风机')).not.toHaveProperty('review')
    expect(http).not.toHaveBeenCalled()
  })

  it('模型只澄清对象或提到其他房间，不能给当前对象补发控制卡', async () => {
    const d = dialog(moved)
    const clarification = '你刚才提到的是书房的空气净化器。'
    d.send.mockResolvedValueOnce({ ...response(clarification), subject: 1 })
    expect(await d.ask('开启')).toMatchObject({ notice: clarification })
    d.send.mockResolvedValueOnce(response('你要开启客厅那台吗？'))
    expect(await d.ask('开启')).not.toHaveProperty('review')
    expect(http).not.toHaveBeenCalled()
  })

  it('讨论和教程可以获得普通回答，无需调用真实设备读数', async () => {
    const d = dialog(moved)
    const answer = '可以在设备详情里点击电源按钮。'
    d.send.mockResolvedValueOnce(response(answer))
    expect(await d.ask('能教我把书房台灯打开吗？')).toMatchObject({ answer: { reply: answer } })
    expect(http).not.toHaveBeenCalled()
  })

  it.each(['调到30%', '把亮度改到 30%', '把它的亮度设为百分之三十'])(
    '数值接续不允许把工作对象换成同类型的另一台设备 %s',
    async (text) => {
      const d = dialog()
      await d.ask('书房台灯亮度多少')
      d.send.mockResolvedValue(response('', control(4, 'brightness', 30)))
      expect(await d.ask(text)).not.toHaveProperty('review')
      expect(http).not.toHaveBeenCalled()
    },
  )

  it('省略设备的数值请求在换选中后先澄清，明确点名可替换旧设备', async () => {
    const d = dialog()
    d.select('lamp')
    await d.ask('书房台灯亮度多少')
    d.select('other')
    d.send.mockResolvedValue(response('', control(4, 'brightness', 30)))
    expect(await d.ask('调到30%')).not.toHaveProperty('review')
    expect(await d.ask('把客厅台灯亮度调到30%')).toMatchObject({
      review: { details: expect.stringMatching(/客厅台灯.*78% → 30%/) },
    })
    expect(http).not.toHaveBeenCalled()
  })

  it('明确点名的数值请求核对模型设备，正确的同设备接续仍可审核', async () => {
    const d = dialog()
    d.send.mockResolvedValueOnce(response('', control(4, 'brightness', 30)))
    expect(await d.ask('把书房台灯亮度调到30%')).not.toHaveProperty('review')
    await d.ask('书房台灯亮度多少')
    d.send.mockResolvedValue(response('', control(3, 'brightness', 30)))
    expect(await d.ask('调到30%')).toMatchObject({
      review: { details: expect.stringMatching(/书房台灯.*50% → 30%/) },
    })
    expect(http).not.toHaveBeenCalled()
  })

  it.each(['为什么要把书房台灯打开', '书房台灯和客厅台灯开哪一盏', '你说的是开启还是关闭', '能教我把书房台灯打开吗？'])(
    '说明和疑问不会由旧焦点生成控制卡 %s',
    async (text) => {
      const d = dialog(moved)
      d.send.mockResolvedValue(response('这里只是解释操作步骤。'))
      expect(await d.ask(text)).not.toHaveProperty('review')
      d.send.mockResolvedValue(response('', control(3, 'on', true)))
      expect(await d.ask(text)).not.toHaveProperty('review')
      expect(http).not.toHaveBeenCalled()
    },
  )

  it('净化器不能上桌，改放桌左后短句控制仍指向净化器', async () => {
    const d = dialog()
    d.send
      .mockResolvedValueOnce(response('', { op: 'moveItem', item: 1, onto: 2 }))
      .mockResolvedValueOnce(response('不能放在桌面上，可以放到旁边。'))
      .mockResolvedValueOnce(response('', { op: 'moveItem', item: 1, near: 2, relation: 'left' }))
      .mockResolvedValueOnce(response('要开启放在桌面上的空气净化器吗？'))
    await expect(d.ask('把书房的空气净化器放在书桌上')).resolves.toHaveProperty('answer')
    expect(http).not.toHaveBeenCalled()
    const ok = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'X-Plan-Revision': 'v1' } })
    http
      .mockResolvedValueOnce(ok({ revision: 1 }))
      .mockResolvedValueOnce(
        ok({ token: 'mock', moves: [{ id: 'air', name: '空气净化器', x: 110, y: 200, roomName: '书房' }] }),
      )
      .mockResolvedValueOnce(ok({ moved: 1 }))
    await expect(d.ask('那就放在书桌的左侧')).resolves.toMatchObject({
      answer: { reply: expect.stringMatching(/净化器.*书桌.*左/) },
    })
    expect(JSON.parse(String(http.mock.calls.at(-1)?.[1].body)).move).toMatchObject({
      itemId: 'air',
      nearId: 'desk',
      relation: 'left',
    })
    http.mockClear()
    await expect(d.ask('开启')).resolves.toMatchObject({
      review: { details: expect.stringMatching(/空气净化器.*关 → 开/) },
    })
    expect(d.send).toHaveBeenLastCalledWith({ focusItem: 1 })
    expect(http).not.toHaveBeenCalled()
  })

  it('移动后的短指令和口语代词沿用工作对象，问状态只看本地读数', async () => {
    const d = dialog(moved)
    await expect(d.ask('开启')).resolves.toMatchObject({
      review: { kind: 'control', details: expect.stringMatching(/净化器.*关 → 开/) },
    })
    expect(d.send).toHaveBeenCalledWith({ focusItem: 1 })
    await expect(d.ask('没有开启吗')).resolves.toMatchObject({ notice: expect.stringMatching(/净化器.*关/) })
    await expect(d.ask('那就开启他')).resolves.toMatchObject({
      review: { details: expect.stringMatching(/净化器.*关 → 开/) },
    })
    expect(http).not.toHaveBeenCalled()
  })

  it('模型建议开错设备、反向或改动布局都不能代替控制请求', async () => {
    for (const edit of [
      control(4, 'on', true),
      control(1, 'on', false),
      { op: 'moveItem' as const, item: 1, dx: 10 },
    ]) {
      const d = dialog(moved)
      d.send.mockResolvedValue(response('已完成', edit))
      expect(await d.ask('把它打开')).not.toHaveProperty('review')
    }
    expect(http).not.toHaveBeenCalled()
  })

  it('查桌面灯的亮度、澄清减半、口头同意后仍等待人工审批', async () => {
    const d = dialog(moved)
    await expect(d.ask('书桌台灯目前的亮度是多少')).resolves.toMatchObject({
      notice: expect.stringMatching(/书房台灯.*50%/),
    })
    d.send.mockResolvedValue(response('要改到 1% 吗？'))
    await expect(d.ask('调到一半')).resolves.toMatchObject({ notice: expect.stringMatching(/50%.*25%/) })
    expect(d.send).toHaveBeenLastCalledWith({ focusItem: 3 })
    const result = await d.ask('对')
    expect(result).toMatchObject({ review: { kind: 'control', details: expect.stringMatching(/书房台灯.*50% → 25%/) } })
    expect(http).not.toHaveBeenCalled()
    if (!('review' in result)) throw Error('missing manual approval')
    http.mockImplementationOnce(async (_url, init) => {
      const command = JSON.parse(String(init.body))
      return new Response(
        JSON.stringify({
          status: 'ok',
          verified: 'simulator',
          requestId: command.requestId,
          value: 25,
          observation: {
            itemId: 'lamp',
            capabilityKey: 'brightness',
            value: 25,
            source: 'manual',
            updatedAt: '2026-05-01T12:00:01.123456Z',
          },
        }),
      )
    })
    await expect(result.review.apply()).resolves.toMatch(/已执行/)
    await expect(result.review.apply()).rejects.toThrow()
    expect(http).toHaveBeenCalledTimes(1)
    expect(http.mock.calls[0][0]).toBe('/api/items/lamp/commands')
    // There is deliberately no websocket event. The checked observation
    // must be available to the next turn before any other transport catches up.
    expect(await d.ask('书房台灯亮度是多少')).toMatchObject({ notice: expect.stringContaining('25%') })
    expect(useLiveStore.getState().states['lamp:brightness'].ts).toBe('2026-05-01T12:00:01.123456Z')
    expect(JSON.parse(String(http.mock.calls[0][1].body))).toMatchObject({
      capabilityKey: 'brightness',
      value: 25,
      expectedUpdatedAt: ts,
    })
  })

  it('亮度没有可靠读数时不能按设备默认值或模型复述计算减半', async () => {
    readings(50, 'timeout')
    const d = dialog()
    d.send.mockResolvedValue(response('目前是 50%，可以调整到 25%。', control(3, 'brightness', 25)))
    await expect(d.ask('把书房台灯的亮度减半')).resolves.toMatchObject({ notice: expect.stringMatching(/读数/) })
    expect(http).not.toHaveBeenCalled()
  })

  it('量程一半不接受模型给出的 1%，补充同意只能打开 50% 的审核卡', async () => {
    readings(80)
    const d = dialog()
    d.send.mockResolvedValue(response('', control(3, 'brightness', 1)))
    await expect(d.ask('书房台灯亮度调到一半')).resolves.toMatchObject({ notice: expect.stringMatching(/量程.*50%/) })
    await expect(d.ask('对')).resolves.toMatchObject({ review: { details: expect.stringMatching(/80% → 50%/) } })
    expect(d.send).toHaveBeenCalledTimes(1)
    expect(http).not.toHaveBeenCalled()
  })

  it('亮度只能调整整数步长时，51% 减半不能接受模型四舍五入后的值', async () => {
    readings(51)
    const d = dialog()
    d.send.mockResolvedValue(response('', control(3, 'brightness', 26)))
    await expect(d.ask('书房台灯亮度减半')).resolves.toMatchObject({
      notice: expect.stringMatching(/51%.*25\.5%.*指定/),
    })
    expect(await d.ask('对')).not.toHaveProperty('review')
    expect(http).not.toHaveBeenCalled()
  })

  it.each(['先别开启它', '10分钟后打开净化器', '别把台灯的亮度降低一半', '对'])(
    '未收到即时指令，即使模型给了可用操作也不展示控制卡 %s',
    async (text) => {
      const d = dialog(moved)
      d.send.mockResolvedValue(response('', control(1, 'on', true)))
      expect(await d.ask(text)).not.toHaveProperty('review')
      expect(http).not.toHaveBeenCalled()
    },
  )

  it('换了话题后不能重新唤起旧的设备目标，主动点名可以重新建立上下文', async () => {
    const d = dialog(moved)
    await d.ask('聊点别的，给我讲个故事')
    d.send.mockResolvedValue(response('', control(1, 'on', true)))
    expect(await d.ask('打开它')).not.toHaveProperty('review')
    await expect(d.ask('打开书房的空气净化器')).resolves.toHaveProperty('review')
    expect(http).not.toHaveBeenCalled()
  })

  it('主动点名消除旧的被动选择状态，下句可以直接补充亮度', async () => {
    const d = dialog({ id: 'lamp', passive: true })
    await d.ask('书房台灯现在的亮度是多少')
    await expect(d.ask('减半')).resolves.toMatchObject({ review: { details: expect.stringMatching(/50% → 25%/) } })
    expect(http).not.toHaveBeenCalled()
  })

  it('新的物品名称取代亮度追问，不向上一盏灯补发指令', async () => {
    const d = dialog()
    await d.ask('书桌台灯的亮度是多少')
    await d.ask('调到一半')
    d.send.mockResolvedValue(response('', control(4, 'on', true)))
    await expect(d.ask('那打开客厅台灯吧')).resolves.toMatchObject({
      review: { details: expect.stringMatching(/客厅台灯.*关 → 开/) },
    })
    expect(await d.ask('对')).not.toHaveProperty('review')
    expect(http).not.toHaveBeenCalled()
  })

  it('已识别的米家灯仍然需要本人先扫码，不能凭短句主动发送控制命令', async () => {
    const mi = { ...scope.items[3], typeKey: 'mijia_desk_lamp', name: '米家智能台灯', attrs: { bound: false } }
    const unbound = {
      ...scope,
      items: [...scope.items.slice(0, 3), mi],
      openMijiaBinding: vi.fn(),
      types: [...scope.types, { ...scope.types[2], key: mi.typeKey, name: mi.name }],
    }
    const result = await editorTurn({
      text: '打开米家智能台灯',
      scope: unbound,
      history: [],
      session: 'one',
      signal: new AbortController().signal,
      remember: vi.fn(),
      propose: vi.fn(),
      saving: vi.fn(),
      send: async () => response('', { op: 'bindDevice', item: 4 }),
    })
    expect(result).toMatchObject({ binding: { itemId: 'other' } })
    expect(http).not.toHaveBeenCalled()
  })

  it.each([
    ['书房台灯亮度调到一半', 50],
    ['把书房台灯亮度设置为当前的一半', 40],
    ['把书桌上的台灯亮度减半', 40],
  ] as const)('区分绝对和相对亮度 %s', async (text, wanted) => {
    readings(80)
    const d = dialog()
    d.send.mockResolvedValue(response('', control(3, 'brightness', wanted)))
    await expect(d.ask(text)).resolves.toMatchObject({
      review: { details: expect.stringContaining('80% → ' + wanted + '%') },
    })
    expect(http).not.toHaveBeenCalled()
  })

  it.each(['换会话', '状态变化', '超时', '撤销', '无先行意图'])('失效线索不能由口头同意恢复控制 %s', async (reason) => {
    const d = dialog({ id: 'lamp', selection: 'other' })
    if (reason !== '无先行意图') await d.ask('调到一半')
    if (reason === '状态变化') readings(60)
    if (reason === '超时') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 65000)
    if (reason === '撤销') await d.ask('算了')
    d.send.mockResolvedValue(response('', control(3, 'brightness', 25)))
    expect(await d.ask('对', reason === '换会话' ? 'two' : 'one')).not.toHaveProperty('review')
    expect(http).not.toHaveBeenCalled()
  })
})
