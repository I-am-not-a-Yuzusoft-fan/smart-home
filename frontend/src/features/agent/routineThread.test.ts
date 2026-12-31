import { describe, it, expect } from 'vitest'
import { routineEdit, checkRevision, revisionNote, resumeRevision } from './routineThread'
import { refineRoutine } from './routines'
import type { Dashboard, Routine } from './client'

const home = {
  id: 'r1',
  title: '回家流程',
  paused: false,
  repeat: 'weekdays',
  actions: [{ itemId: 'lamp', on: true, minute: 1080 }],
} as Routine
const old = { ...home, id: 'r2', title: '睡前关灯' }
const dashboard = {
  now: '2026-12-30T16:00:00+08:00',
  zone: 'Asia/Shanghai',
  routines: [home, old],
  items: [{ id: 'lamp', name: '客厅台灯', typeKey: 'desk_lamp', room: '客厅', schedulable: true }],
} as Dashboard
describe('已发布任务的对话修改', () => {
  it.each(['把刚才的改到，呃……', '帮我把回家流程调到', '那个任务换成……'])('中断的时间修改只绑定已有任务 %s', (text) => {
    const ref = routineEdit(text, dashboard, 'r1')
    expect(ref).toMatchObject({ id: 'r1' })
    const history = [
      { text, user: true },
      { text: '几点？', waitingRoutineId: 'r1' },
    ]
    expect(resumeRevision('嗯，那就晚上八点吧', dashboard, history)).toMatchObject({ prior: home })
    expect(resumeRevision('周末', dashboard, history)).toMatchObject({ prior: home })
    expect(resumeRevision('晚上八点', { ...dashboard, routines: [old] }, history)).toMatchObject({
      prior: expect.stringMatching(/任务/),
    })
    expect(
      resumeRevision('晚上八点', dashboard, [...history, { text: '换个话题', user: true }, { text: '好的' }]),
    ).toBeUndefined()
    for (const other of [
      '晚上八点吗？',
      '现在关灯',
      '另建每天八点的定时',
      '先不改了',
      '刚才我说啥',
      '晚上八点关风扇',
    ]) {
      expect(resumeRevision(other, dashboard, history)).toBeUndefined()
    }
  })
  it('无需重复刚才的步骤范围，不能用新时刻把所有设备一起改掉', () => {
    const history = [
      { text: '把回家流程里的客厅台灯改到……', user: true },
      { text: '几点？', waitingRoutineId: 'r1' },
    ]
    expect(resumeRevision('晚上八点', dashboard, history)?.request).toBe('把回家流程里的客厅台灯改到晚上八点')
  })
  it('设备调节和普通询问不能被截断的定时任务截走', () => {
    expect(routineEdit('把客厅台灯亮度调到……', dashboard, 'r1')).toBeUndefined()
    expect(routineEdit('请问之前改到几点', dashboard, 'r1')).toBeUndefined()
  })
  it.each([
    '把刚才的改到八点',
    '还是改到晚上八点吧',
    '换成周末',
    '把之前的任务改成工作日',
    '就改到 20:00',
    '改成晚上8点',
    '刚才那个，调到八点',
  ])('从发布回执恢复，不按列表序号猜 %s', (text) => {
    expect(routineEdit(text, dashboard, 'r1')).toMatchObject({ id: 'r1' })
  })
  it('明确指定另一条优先于上次回执，任务已替换或同名时只追问', () => {
    expect(routineEdit('把睡前关灯改到九点', dashboard, 'r1')).toMatchObject({ id: 'r2' })
    expect(routineEdit('把刚才的改到9点', dashboard, 'r3')).toMatch(/定时任务|哪/)
    expect(routineEdit('把回家流程改成周末', { ...dashboard, routines: [home, { ...home, id: 'r3' }] }, 'r1')).toMatch(
      /哪|同名/,
    )
  })
  it.each([
    '再设一个每天八点的关灯任务',
    '把小灯亮度改成65%',
    '改成暖光',
    '把客厅台灯改为蓝色',
    '改成8点可以吗？',
    '别改到七点',
    '说明一下刚才那个',
    '设一个新的回家流程',
    '每天8点开灯',
  ])('不让前一条记录把其它意图变成修改 %s', (text) => {
    expect(routineEdit(text, dashboard, 'r1')).toBeUndefined()
  })
  it('不把模型改掉的设备和开关混入改时间的预览', () => {
    const step = { ...home.actions[0], minute: 1200 }
    const draft = { ...home, actions: [step] }
    expect(checkRevision('把刚才的改到晚上8点', dashboard, draft, home)).toBeUndefined()
    for (const mismatch of [{ on: false }, { minute: 480 }, { itemId: 'another' }])
      expect(
        checkRevision('把刚才的改到晚上8点', dashboard, { ...draft, actions: [{ ...step, ...mismatch }] }, home),
      ).toBeTruthy()
    expect(checkRevision('把刚才的改到晚上8点', dashboard, { ...draft, repeat: 'daily' }, home)).toBeTruthy()
  })
  it('未授权修改，收到修改措辞也不能自动新建另一条', () => {
    expect(routineEdit('改到晚上7点', dashboard)).toMatch(/哪|定时任务/)
    expect(routineEdit('把刚才的改到晚上7点', { ...dashboard, routines: [old] }, 'r1')).toMatch(/哪|定时任务/)
  })
  it('长时间打开聊天后以本轮住宅时间核对跨天延迟，不采用旧面板时间', () => {
    const proposal = {
      ...home,
      repeat: 'once' as const,
      date: '2026-12-31',
      actions: [{ itemId: 'lamp', minute: 4, on: false }],
    }
    const text = '5分钟后关掉客厅台灯'
    expect(checkRevision(text, dashboard, proposal)).toBeTruthy()
    const plannedAt = '2026-12-30T23:59:45+08:00'
    expect(checkRevision(text, dashboard, proposal, undefined, plannedAt)).toBeUndefined()
    expect(checkRevision(text, dashboard, { ...proposal, date: '2026-12-30' }, undefined, plannedAt)).toBeTruthy()
  })
})

const at = (itemId: string, minute: number, on: boolean) => ({ itemId, minute, on })
const reading = {
  ...home,
  id: 'r3',
  title: '阅读计划',
  actions: [at('study', 480, true), at('lamp', 540, true)],
}
const data = {
  ...dashboard,
  routines: [home, reading],
  items: [
    ...dashboard.items,
    { id: 'study', room: '书房', name: '阅读灯', typeKey: 'desk_lamp', schedulable: true },
    { id: 'fan', room: '书房', name: '风扇', typeKey: 'fan', schedulable: true },
  ],
} as Dashboard

describe('澄清、修改与建立新任务的边界', () => {
  it('本地模式中一条口语追述可以完整走到周末草案', () => {
    const prompt = '刚才那个，换成周末'
    const prior = routineEdit(prompt, data, reading.id)
    expect(prior).toMatchObject({ id: reading.id })
    expect(refineRoutine(reading, revisionNote(prompt, reading), data)).toMatchObject({
      repeat: 'weekends',
      actions: reading.actions,
    })
  })
  it.each([
    '把阅读计划里的书房阅读灯改到十点',
    '把刚才那条任务里的书房阅读灯改到十点',
    '刚才那个，书房阅读灯调到十点',
    '把「阅读计划」里的书房阅读灯换到十点',
  ])('标题或指代可以略去，步骤范围必须保留 · %s', (text) => {
    const receipt = text.includes('阅读计划') ? home.id : reading.id
    expect(routineEdit(text, data, receipt)).toMatchObject({ id: reading.id })
    const expected = { ...reading, actions: [at('lamp', 540, true), at('study', 600, true)] }
    expect(refineRoutine(reading, revisionNote(text, reading), data)).toMatchObject({
      actions: expected.actions,
    })
    expect(checkRevision(text, data, expected, reading)).toBeUndefined()
    const wrong = { ...reading, actions: [at('study', 540, true), at('lamp', 600, true)] }
    expect(checkRevision(text, data, wrong, reading)).toMatch(/这次方案改变了你没有指定/)
  })

  it('不因提到刚才就忽略用户明确指定的另一条未知任务', () => {
    expect(routineEdit('把刚才的午休任务改到三点', data, reading.id)).toMatch(/你想修改哪条定时任务/)
    expect(routineEdit('把午后阅读计划改到三点', data, reading.id)).toMatch(/你想修改哪条定时任务/)
  })
  it.each(['把刚才那个改成关闭', '把阅读计划改成关闭', '改成关闭'])('保留开关调整前的设备与时间 · %s', (text) => {
    expect(routineEdit(text, data, reading.id)).toMatchObject({ id: reading.id })
    const valid = { ...reading, actions: reading.actions.map((a) => ({ ...a, on: false })) }
    expect(checkRevision(text, data, valid, reading)).toBeUndefined()
    expect(checkRevision(text, data, { ...valid, actions: [at('fan', 480, false)] }, reading)).toBeTruthy()
    expect(checkRevision(text, data, reading, reading)).toBeTruthy()
  })
  it('同灯有两个时刻时，修订原时刻只能影响其中一步', () => {
    const prior = { ...reading, actions: [at('study', 480, true), at('study', 600, false)] }
    const text = '把刚才八点那一步改到九点'
    const expected = { ...prior, actions: [at('study', 540, true), at('study', 600, false)] }
    expect(refineRoutine(prior, revisionNote(text, prior), data)).toMatchObject({ actions: expected.actions })
    expect(checkRevision(text, data, expected, prior)).toBeUndefined()
    expect(
      checkRevision(text, data, { ...prior, actions: [at('study', 420, true), at('study', 540, false)] }, prior),
    ).toBeTruthy()
  })
  it('分句中的去除步骤和时间调整可以共存', () => {
    const text = '把刚才的改到下午六点，去掉书房阅读灯'
    const expected = { ...reading, actions: [at('lamp', 1080, true)] }
    expect(refineRoutine(reading, revisionNote(text, reading), data)).toMatchObject({ actions: expected.actions })
    expect(checkRevision(text, data, expected, reading)).toBeUndefined()
    expect(checkRevision(text, data, { ...reading, actions: [at('study', 1080, true)] }, reading)).toBeTruthy()
  })
  it('步骤内的否定和撤销整句话有不同结果', () => {
    const text = '把刚才的改到下午六点，书房阅读灯先别开'
    expect(routineEdit(text, data, reading.id)).toMatchObject({ id: reading.id })
    expect(refineRoutine(reading, revisionNote(text, reading), data)).toMatchObject({
      actions: [at('lamp', 1080, true)],
    })
    expect(routineEdit('把刚才的改到下午六点，算了，别改了', data, reading.id)).toBeUndefined()
  })
  it.each(['把这个台灯改成关闭', '把那个设备改成开启'])('即时设备指令不能隐式覆盖上次发布的任务 · %s', (prompt) => {
    expect(routineEdit(prompt, data, reading.id)).toBeUndefined()
  })
  it('完整重写时接受同一盏灯的新开关步骤，不能只剩末步、增加别的灯或改变周期', () => {
    const prior = { ...reading, actions: [at('study', 480, true)] }
    const text = '把阅读计划改成八点开灯，晚上九点关灯'
    const next = { ...prior, actions: [at('study', 480, true), at('study', 1260, false)] }
    expect(checkRevision(text, data, next, prior)).toBeUndefined()
    expect(checkRevision(text, data, { ...next, actions: [next.actions[1]] }, prior)).toBeTruthy()
    expect(
      checkRevision(text, data, { ...next, actions: [...next.actions, at('lamp', 1260, false)] }, prior),
    ).toBeTruthy()
    expect(checkRevision(text, data, { ...next, repeat: 'daily' }, prior)).toBeTruthy()
    expect(checkRevision('改成工作日八点开灯，25点关灯', data, next, prior)).toBeTruthy()
  })
  it('多次操作同一设备时，单改时间不能删去其中一次操作', () => {
    const prior = { ...reading, actions: [at('study', 480, true), at('study', 600, false)] }
    expect(
      checkRevision(
        '把书房阅读灯改到九点',
        data,
        {
          ...prior,
          actions: [at('study', 540, true)],
        },
        prior,
      ),
    ).toBeTruthy()
  })
  it('允许模型理解未收录的步骤选择方式，改时间仍须保留设备、方向和范围', () => {
    const text = '把最后一步改到十点'
    const result = { ...reading, actions: [at('study', 480, true), at('lamp', 600, true)] }
    expect(checkRevision(text, data, result, reading)).toBeUndefined()
    for (const actions of [
      [at('study', 480, true), at('fan', 600, true)],
      [at('study', 480, true), at('lamp', 600, false)],
      [at('study', 480, true), at('lamp', 660, true)],
      [at('study', 540, true), at('lamp', 600, true)],
    ])
      expect(checkRevision(text, data, { ...reading, actions }, reading)).toBeTruthy()
  })
  it.each(['改到25点', '改到10:85', '改成工作日'])('错误时刻或未改变的周期不能成为修改范围的理由 · %s', (text) => {
    expect(checkRevision(text, data, { ...reading, actions: [at('fan', 480, true)] }, reading)).toBeTruthy()
  })
  it('模型仍能处理本地语法以外的新增、替换和相对调整', () => {
    const withFan = { ...reading, actions: [...reading.actions, at('fan', 570, true)] }
    expect(checkRevision('读书半个小时以后，再帮我开个风扇', data, withFan, reading)).toBeUndefined()
    expect(
      checkRevision(
        '把客厅台灯那一步换成打开书房风扇',
        data,
        {
          ...reading,
          actions: [at('study', 480, true), at('fan', 540, true)],
        },
        reading,
      ),
    ).toBeUndefined()
    expect(
      checkRevision(
        '把所有步骤都提前一刻钟',
        data,
        {
          ...reading,
          actions: [at('study', 465, true), at('lamp', 525, true)],
        },
        reading,
      ),
    ).toBeUndefined()
  })
})
