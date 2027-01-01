import { describe, expect, it } from 'vitest'
import type { AgentItem, Dashboard, Routine } from './client'
import { factRequest, readDotFact, followResult, sameFactAccess, readOnlyTurn } from './dotFacts'

const day = '2026-12-31'
const zone = 'Asia/Shanghai'
const slot = 23 * 60 + 10
const light = {
  id: 'main',
  name: '主灯',
  room: '客厅',
  typeKey: 'ceiling_light',
  typeName: '吸顶灯',
  kind: 'device',
  on: true,
  updated: day + 'T23:05:00+08:00',
  status: 'normal',
  schedulable: true,
} as AgentItem
const other = { ...light, id: 'other', room: '卧室' }
const off = { itemId: light.id, minute: slot, on: false }
const target = (i: AgentItem) => ({ room: i.room, name: i.name, type: i.typeKey })
const saved: Routine = {
  title: '夜间关灯',
  id: 'close',
  start: day,
  date: day,
  repeat: 'once',
  actions: [off],
  targets: [target(light)],
  paused: false,
  zone,
  completed: 0,
  lastSlot: -1,
}
const home = { ...saved, title: '回家', id: 'arrival', actions: [{ ...off, minute: 1200, on: true }] }
const running = { status: 'running', lastSlot: slot, lastDate: day } as const
const ok = { ...running, status: 'ok', completed: 1 } as const
function data(changes: Partial<Routine> = {}, time = '23:07') {
  return {
    now: day + 'T' + time + ':00+08:00',
    zone,
    revision: 3,
    tools: { enabled: true, dot: true, inventory: true, schedule: true, reminders: false, control: false },
    items: [light, other],
    routines: [home, { ...saved, ...changes }],
  } as Dashboard
}
const ask = (prompt: string, current = data(), id = saved.id) => readDotFact(factRequest(prompt)!, current, id)

describe('Dot 用户在发布后的真实问题', () => {
  it.each([
    '为什么没有打开',
    '刚才的定时任务没有打开米家台灯',
    '米家台灯为什么没有打开',
    '米家台灯打开了吗',
    '那为什么没亮',
    '没有开启',
    '刚才的任务没反应',
  ])('同一台灯先开再关，追问「%s」能定位开灯步骤', (prompt) => {
    const lamp = { ...light, name: '米家智能台灯', typeKey: 'mijia_desk_lamp', typeName: '台灯', on: false }
    const current = data(
      {
        actions: [
          { ...off, on: true },
          { ...off, minute: slot + 5 },
        ],
        targets: [target(lamp), target(lamp)],
        ...running,
        status: 'blocked',
      },
      '23:11',
    )
    current.items[0] = lamp
    const request = factRequest(prompt, [], undefined, current.items)
    expect(request).toBeDefined()
    const answer = readDotFact(request!, current, saved.id)
    expect(answer.text).toContain('米家智能台灯')
    expect(answer.text).toMatch(/受阻|失败|未执行|没有执行/)
    expect(answer.text).toContain('23:10')
    expect(answer.text).not.toContain('让位')
  })

  it('消歧后继承开关方向，没选定或同名时不猜测是谁操作过', () => {
    const lamp = { ...light, name: '米家智能台灯', typeName: '台灯', on: false }
    const current = data(
      {
        ...running,
        status: 'blocked',
        block: { code: 'manual_yield' },
        actions: [
          { ...off, on: true },
          { ...off, minute: slot + 5 },
        ],
        targets: [target(lamp), target(lamp)],
      },
      '23:11',
    )
    current.items = [lamp, { ...lamp, id: 'other', name: '书房台灯', room: '书房' }]
    const prompt = '台灯为什么没有打开'
    const first = ask(prompt, current)
    expect(first.text).not.toMatch(/手动|成功/)
    const follow = factRequest(
      '米家智能台灯',
      [{ user: true, text: prompt }, { text: first.text }],
      undefined,
      current.items,
    )
    expect(follow?.direction).toBe(true)
    expect(readDotFact(follow!, current, saved.id).text).toContain('手动操作')
    expect(ask('刚才的定时任务没打开米家台灯', current, '').text).toContain('手动操作')
    expect(ask('书房台灯没亮', current).text).not.toMatch(/手动|米家/)
    expect(factRequest('如果定时任务没亮怎么办')).toBeUndefined()
    expect(factRequest('如何避免定时任务没打开')).toBeUndefined()
  })

  it('模型识别出自由表达的读操作时，应用校对名称、房间和回执，不让模型索引替人消歧', () => {
    const current = data({ ...running, status: 'blocked', block: { code: 'manual_yield' } }, '23:11')
    const query = (prompt: string, itemId = light.id) =>
      readDotFact(factRequest(prompt, [], { tool: 'task_result', itemId }, current.items)!, current, saved.id)
    expect(query('等半天了，客厅的主灯一点动静都没有，怎么回事？').text).toContain('手动操作')
    for (const question of [
      '等半天了，主灯一点动静都没有，怎么回事？',
      '卧室主灯这是怎么回事',
      '客厅和卧室主灯怎么回事',
    ]) {
      expect(query(question).text).not.toContain('手动操作')
    }
    expect(query('等半天了，客厅主灯怎么回事', other.id).text).not.toContain('手动操作')
  })

  it('按家庭时间和本对话发布 ID 回答，不借用同一盏灯的回家任务', () => {
    expect(ask('现在几点了？').text).toContain('23:07')
    const { text, follow } = ask('关闭后提醒我已经关闭')
    expect(text).toContain('23:10')
    expect(text).toContain('窗口')
    expect(follow?.id).toBe(saved.id)
    const pending = ask('关闭了吗？')
    expect(pending.text).toMatch(/还没到|尚未到/)
    expect(pending.text).toContain('开启')
    expect(pending.follow).toBeUndefined()
    expect(ask('关好了没', data(running, '23:10')).text).toContain('执行中')
    const current = data(ok, '23:15')
    current.items[0] = { ...light, updated: day + 'T23:12:00+08:00' }
    const result = followResult(follow!, current)!
    expect(result).toMatch(/成功|完成/)
    expect(result).toMatch(/23:12.*开启|开启.*23:12/)
    expect(ask('关闭后提醒我', current).follow).toBeUndefined()
  })

  it('状态追问与参数报错后的设备确认保持只读', () => {
    const request = factRequest('对，就是客厅主灯', [{ text: '你是想查一下刚才那盏灯的状态吗？' }])
    expect(readDotFact(request!, data(), saved.id).text).toContain('客厅')
    for (const text of ['刚才为什么说参数无效？', '对，就是客厅主灯', '关了吗？', '查一下灯的状态', '你好']) {
      expect(readOnlyTurn(text)).toBe(true)
    }
    expect(readOnlyTurn('现在帮我关客厅主灯')).toBe(false)
    expect(factRequest('对，就是客厅主灯')).toBeUndefined()
  })

  it.each(['它亮度多少？', '那它现在的亮度是多少', '亮度呢？', '它的亮度还是 50% 吗？'])(
    '%s 复核刚查询的卧室主灯，不借用客厅任务或用户猜测的数字',
    (prompt) => {
      const current = data()
      const { focus } = ask('卧室主灯开着吗', current)
      const request = factRequest(prompt, [], undefined, current.items)!
      const readings = [
        { key: 'color_temp', value: 4700, at: current.now, source: 'manual' },
        { key: 'brightness', value: 34, at: '2026-12-31T15:06:05Z', source: 'device' },
      ]
      const result = readDotFact(request, current, saved.id, undefined, { focus, readings })
      expect(result.text).toMatch(/卧室.*亮度.*34%.*23:06/)
      expect(result.text).not.toMatch(/客厅|4700|50%/)
      expect(result.focus?.id).toBe(other.id)
      expect(result.follow).toBeUndefined()
      expect(result.finished).toBeUndefined()
      expect(readDotFact(request, current, saved.id, undefined, { readings }).text).not.toContain('34%')
    },
  )

  it('追问读数时重名须先澄清，指定新房间可换设备，控制和建议不触发读取', () => {
    const current = data()
    const readings = [{ key: 'brightness', value: 37, at: current.now, source: 'device' }]
    const { focus } = ask('卧室主灯开着吗', current)
    function read(prompt: string, prior: { text: string }[] = []) {
      const request = factRequest(prompt, prior, undefined, current.items)!
      return readDotFact(request, current, saved.id, undefined, { focus, readings })
    }
    const question = read('主灯的亮度是多少')
    expect(question.text).not.toContain('37%')
    expect(read('客厅主灯', [question]).text).toMatch(/客厅.*37%/)
    expect(read('查看客厅主灯的亮度').focus?.id).toBe(light.id)
    for (const text of [
      '亮度调到一半',
      '帮我把它亮度调低',
      '灯的亮度多少比较适合阅读？',
      '你记得上次说的亮度是多少吗',
    ]) {
      expect(factRequest(text, [], undefined, current.items)).toBeUndefined()
    }
  })

  it('超时、未来、缺失及不同属性的读数均不可用，换房间或模型提出其他设备后不复用', () => {
    const current = data()
    const { focus } = ask('卧室主灯状态', current)
    const request = factRequest('它亮度多少')!
    const sample = { key: 'brightness', value: 73, at: current.now, source: 'device' }
    for (const readings of [
      [],
      [{ ...sample, source: 'timeout' }],
      [{ ...sample, key: 'volume' }],
      [{ ...sample, at: '2027-01-01T01:00:00Z' }],
      [{ ...sample, value: false }],
    ]) {
      const answer = readDotFact(request, current, saved.id, undefined, { focus, readings })
      expect(answer.text).toContain('没有可核实')
      expect(answer.text).not.toContain('73')
    }
    const drift = factRequest('它亮度多少', [], { tool: 'task_result', itemId: light.id })!
    expect(readDotFact(drift, current, saved.id, undefined, { focus, readings: [sample] }).text).not.toContain('73')
    current.items[1] = { ...other, room: '厨房' }
    expect(readDotFact(request, current, saved.id, undefined, { focus, readings: [sample] }).text).not.toContain('73')
  })

  it.each([
    '查看客厅主灯状态',
    '现在客厅主灯是开是关？',
    '客厅主灯现在是什么状态？',
    '告诉我客厅主灯现在开着吗',
    '客厅主灯还亮着吗',
    '客厅主灯的开关状态怎么样',
  ])('%s 只查设备当前读数，不要求选择同一盏灯的开关步骤', (prompt) => {
    const current = data({ actions: [home.actions[0], off], targets: [target(light), target(light)] })
    const answer = ask(prompt, current)
    expect(answer.text).toContain('客厅')
    expect(answer.text).toContain('最近一次读数为开启')
    expect(answer.text).not.toMatch(/23:10|回执|哪一步/)
    expect(answer.follow).toBeUndefined()
    expect(answer.finished).toBeUndefined()
  })

  it('当前状态不借用任务的授权、目标或时间，也不影响进行中的跟进', () => {
    const current = data(ok, '23:12')
    current.items[1] = { ...other, on: false }
    expect(ask('告诉我卧室主灯开着吗', current).text).toContain('读数为关闭')
    expect(ask('现在客厅主灯开着吗', current).finished).toBeUndefined()
    expect(ask('刚才的关灯任务执行了吗', current).text).toContain('成功')
    current.tools.schedule = false
    expect(ask('客厅主灯现在开着吗', current).text).toContain('读数为开启')
    expect(ask('主灯现在开着吗', current).text).not.toContain('读数为')
    current.tools.inventory = false
    expect(ask('客厅主灯现在开着吗', current).text).not.toContain('读数为')
  })

  it('设备重名时单说“对”不能替用户选房间，补全设备名仍只查询状态', () => {
    const question = ask('看看主灯状态')
    const reply = (s: string) => readDotFact(factRequest(s, [question], undefined, data().items)!, data(), saved.id)
    expect(reply('对').text).not.toMatch(/读数为|23:10/)
    expect(reply('对，就是客厅主灯').text).toContain('读数为开启')
    expect(reply('对，就是客厅主灯').text).not.toContain('23:10')
    expect(reply('卧室主灯').text).toContain('卧室')
    expect(factRequest('现在打开客厅主灯', [question])).toBeUndefined()
    const whichStep = ask('主灯关了吗')
    const unclear = factRequest('对', [whichStep], { tool: 'task_result', itemId: light.id }, data().items)!
    expect(readDotFact(unclear, data(), saved.id).text).not.toMatch(/读数为|23:10/)
  })

  it('用户自定义名称中的“的”和“开关”不改变设备或查询意图', () => {
    const renamed = { ...light, name: '爸爸的开关' }
    const current = { ...data(), items: [renamed, { ...other, name: renamed.name }] }
    const question = ask('爸爸的开关现在是开还是关', current)
    expect(question.text).not.toContain('读数为')
    const answer = factRequest('客厅的爸爸的开关', [question], undefined, current.items)!
    expect(readDotFact(answer, current, saved.id).text).toContain('读数为开启')
  })

  it('切换到卧室主灯后代词沿用已核对的卧室目标，读取新状态，不回到客厅旧任务', () => {
    const current = data()
    const { focus } = ask('卧室主灯现在开着吗', current)
    expect(focus?.id).toBe(other.id)
    current.items[1] = { ...other, on: false, updated: day + 'T23:06:00+08:00' }
    const next = (text: string) => readDotFact(factRequest(text)!, current, saved.id, undefined, { focus })
    for (const prompt of ['它现在开着吗？', '它关了吗？', '还亮着吗？', '灯还开着吗？']) {
      const answer = next(prompt)
      expect(answer.text).toContain('卧室')
      expect(answer.text).toContain('读数为关闭')
      expect(answer.text).toContain('23:06')
      expect(answer.text).not.toContain('客厅')
    }
    expect(next('客厅主灯状态').focus?.id).toBe(light.id)
    expect(next('之前的任务执行了吗').text).toContain('客厅')
    expect(next('它关闭后提醒我').follow).toBeUndefined()
    expect(next('任务完成后告诉我').follow?.id).toBe(saved.id)
  })

  it('会话恢复时只有旧发布记录，或者先前查询的设备已变更，避免用任务覆盖当前指代', () => {
    const { focus } = ask('卧室主灯状态')
    const prompt = factRequest('它现在是开还是关？')!
    expect(readDotFact(prompt, data(), saved.id).text).not.toContain('读数为')
    for (const change of [{ room: '厨房' }, { name: '次灯' }, { typeKey: 'fan' }, { id: 'replaced' }]) {
      const current = data()
      current.items[1] = { ...other, ...change }
      expect(readDotFact(prompt, current, saved.id, undefined, { focus }).text).not.toContain('读数为')
    }
    const drift = factRequest('它现在开着吗', [], { tool: 'task_result', itemId: light.id })!
    expect(readDotFact(drift, data(), saved.id, undefined, { focus }).text).not.toContain('读数为')
  })

  it.each([
    '你还在跟进吗？',
    '现在还在跟进吗',
    '你停止跟进了吗？',
    '查看跟进状态',
    '这条任务还在跟进吗',
    '现在你还在跟进吗',
  ])('%s 只读当前窗口，模型不能擅自订阅或停止', (prompt) => {
    const request = factRequest(prompt, [], { tool: 'follow_result' })!
    expect(request.kind).toBe('tracking')
    const current = readDotFact(request, data(), saved.id, undefined, { following: true })
    expect(current.text).toContain('正在跟进')
    expect(current.follow).toBeUndefined()
    expect(current.finished).toBeUndefined()
    expect(readDotFact(request, data(), saved.id).text).toContain('没有正在跟进')
    expect(factRequest('停止跟进')?.kind).toBe('stop')
  })

  it('查灯不改变当前跟进，也不申请提醒或设备控制', () => {
    const current = data()
    const grants = { ...current.tools }
    const { focus } = ask('卧室主灯状态', current)
    const answer = readDotFact(factRequest('灯还开着吗')!, current, saved.id, undefined, { focus, following: true })
    expect(answer.text).toContain('卧室')
    expect(answer.follow).toBeUndefined()
    expect(answer.finished).toBeUndefined()
    expect(current.tools).toEqual(grants)
  })

  it.each([
    '让客厅主灯保持开着',
    '请把客厅主灯设为关闭状态',
    '明早八点提醒我看客厅主灯状态',
    '提醒我查一下主灯是否开着',
    '记住客厅主灯的状态',
    '帮我把主灯亮度调低',
  ])('%s 不冒充只读开关查询或订阅', (text) => expect(factRequest(text)).toBeUndefined())

  it('不把非法时间或指定的另一天映射到已有的一次任务', () => {
    expect(ask('22:70 关灯后通知我').follow).toBeUndefined()
    const after = data(ok)
    after.now = '2027-01-01T00:01:00+08:00'
    expect(ask('昨天的关灯任务执行了吗', after).text).toContain('成功')
    expect(ask('今天的关灯任务执行了吗', after).text).not.toContain('成功')
  })

  it.each(['task_result', 'follow_result'] as const)('模型 %s 不可替用户选设备或发起跟进', (tool) => {
    for (const prompt of ['告诉我卧室主灯的状态', '查看主灯状态', '主灯还开着吗']) {
      const request = factRequest(prompt, [], { tool, itemId: light.id })!
      const answer = readDotFact(request, data(), saved.id)
      expect(answer.text).not.toMatch(/读数为|23:10/)
      expect(answer.follow).toBeUndefined()
    }
    expect(factRequest('你会在任务完成后提醒我吗？', [], { tool })?.kind).not.toBe('follow')
    expect(factRequest('能不能解释任务完成后的通知', [], { tool })?.kind).not.toBe('follow')
  })

  it('只按住宅时间跟进跨午夜的原回执，超过等待期或被次日覆盖后不再认领', () => {
    const late = { ...saved, repeat: 'daily' as const, date: undefined, actions: [{ ...off, minute: 1439 }] }
    const start = data(late, '23:58')
    const watch = ask('关灯后告诉我', start).follow!
    const active = { ...late, ...running, lastSlot: 1439 }
    const midnight = { ...data(active), now: '2026-12-31T16:01:00Z' }
    expect(followResult(watch, midnight)).toBeUndefined()
    const ended = { ...midnight, routines: [{ ...active, status: 'ok' as const, completed: 1 }] }
    expect(followResult(watch, ended)).toContain('成功')
    expect(ask('刚才的关灯任务执行了吗', ended).text).toContain('成功')
    expect(ask('今天的关灯任务执行了吗', ended).text).not.toContain('成功')
    expect(followResult(watch, { ...midnight, now: '2027-01-01T00:16:00+08:00' })).toContain('过期')
    const next = { ...ended, routines: [{ ...ended.routines[0], lastDate: '2027-01-01' }] }
    expect(followResult(watch, next)).not.toMatch(/成功|执行中/)
  })

  it('泛指的灯以本次任务内唯一设备为准，名字里的开关不算操作动词', () => {
    expect(ask('关灯以后跟我说一下').follow?.id).toBe(saved.id)
    const switchItem = { ...light, room: '玄关', name: '墙壁开关' }
    const current = data({ targets: [target(switchItem)], actions: [{ ...off, on: true }] })
    current.items[0] = switchItem
    expect(ask('玄关的墙壁开关打开以后告诉我', current).follow?.id).toBe(saved.id)
    expect(ask('玄关的墙壁开关关闭以后告诉我', current).follow).toBeUndefined()
    expect(ask('告诉我执行结果').follow).toBeUndefined()
    expect(ask('关闭了吗？告诉我').follow).toBeUndefined()
  })

  it('账号对家庭的授权版本过期、绑定已变化时不复用原跟进', () => {
    const archived = { ...saved, access: 'old', targets: [{ ...target(light), stamp: 'v1' }] }
    const request = factRequest('关闭后提醒我')!
    expect(readDotFact(request, data(archived), saved.id, 'new').follow).toBeUndefined()
    const watch = readDotFact(request, data(archived), saved.id, 'old').follow!
    const changed = { ...archived, ...ok, targets: [{ ...target(light), stamp: 'v2' }] }
    expect(followResult(watch, data(changed, '23:11'))).not.toContain('成功')
  })

  it.each([
    '10分的时候关闭客厅主灯',
    '先关灯再提醒我',
    '明早八点提醒我关灯',
    '提醒我去关灯',
    '不要提醒我',
    '如果关上后提醒我会怎样？',
    '现在把灯关了',
    '刚才为什么说参数无效',
    '你好',
    '关了以后你提醒过我吗',
    '关灯后无需提醒我',
    '关灯后提醒我去关风扇',
  ])('%s 不授予模型跟进权限', (prompt) => {
    expect(factRequest(prompt)?.kind).not.toBe('follow')
    expect(factRequest(prompt, [], { tool: 'follow_result', itemId: light.id })?.kind).not.toBe('follow')
  })

  it('模型只可补充已核对的物品，不替用户消歧或请求跟进', () => {
    const request = factRequest('客厅的主灯关了吗', [], { tool: 'task_result', itemId: other.id })
    expect(readDotFact(request!, data(), saved.id).text).not.toContain('卧室')
    expect(ask('地下室的主灯关了吗').text).not.toContain('开启')
    expect(ask('主灯关了吗', data(), '').text).not.toContain('开启')
    expect(ask('卧室主灯关了吗').text).toContain('卧室')
    expect(ask('卧室主灯关了吗').text).not.toContain('23:10')
    expect(ask('关闭后告诉我', data(), 'missing').follow).toBeUndefined()
    expect(ask('执行完通知我', data({ paused: true })).follow).toBeUndefined()
  })

  it('同一分钟按成功前缀计数，单个失败不会抹去其他步骤成功', () => {
    const both = { actions: [off, { ...off, itemId: other.id }], targets: [target(light), target(other)] }
    expect(ask('关好告诉我', data(both)).follow).toBeUndefined()
    const first = ask('客厅主灯关好以后告诉我', data(both)).follow!
    const second = ask('卧室主灯关好以后告诉我', data(both)).follow!
    const partial = data({ ...both, ...ok, status: 'blocked' }, '23:11')
    expect(followResult(first, partial)).toMatch(/成功|完成/)
    expect(followResult(second, partial)).toMatch(/受阻|失败/)
    expect(ask('刚才的任务执行了吗', partial).text).toContain('1/2')
    expect(ask('任务完成后告诉我', data(both)).follow).toBeDefined()
  })

  it('昨天的回执、脏计数和过期读数不能证明本次成功', () => {
    const recurring = { ...ok, repeat: 'daily' as const, start: '2026-12-30', date: undefined, lastDate: '2026-12-30' }
    const last = ask('关闭了吗', data(recurring))
    expect(last.text).toContain('23:10')
    expect(last.text).not.toContain('成功')
    expect(ask('关闭了吗', data({ ...ok, completed: 0 }, '23:12')).text).not.toContain('成功')
    const missing = data()
    missing.items[0] = { ...light, updated: null }
    expect(ask('关闭了吗', missing).text).not.toContain('开启')
    const next = data({ ...running, status: 'missed', lastSlot: -1 })
    next.now = '2027-01-01T00:01:00+08:00'
    expect(followResult(ask('关闭后提醒我').follow!, next)).toContain('错过')
  })

  it('拒绝失效授权、变更的任务或设备、不同房间下的旧身份', () => {
    const prior = data()
    const watch = ask('关了以后跟我说一声').follow!
    for (const next of [
      { ...prior, revision: 4 },
      { ...prior, zone: 'UTC' },
      ...['enabled', 'dot', 'inventory', 'schedule'].map((key) => ({
        ...prior,
        tools: { ...prior.tools, [key]: false },
      })),
    ])
      expect(sameFactAccess(prior, next)).toBe(false)
    const replaced = data(ok, '23:11')
    replaced.items[0] = { ...light, room: '厨房' }
    for (const next of [replaced, data({ ...ok, actions: [{ ...off, on: true }] }, '23:11'), data({ id: 'new' })]) {
      expect(followResult(watch, next)).not.toMatch(/成功|厨房|开启/)
    }
  })
})
