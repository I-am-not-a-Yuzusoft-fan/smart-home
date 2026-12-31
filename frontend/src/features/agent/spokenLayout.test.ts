import { describe, it, expect } from 'vitest'
import type { Scene } from './sceneReferences'
import type { WorkFocus } from './workMemory'
import { workForTurn, groundCanvasEdit, discussionFocus } from './spatialIntent'
import { decodeFocus } from './workMemory'
import type { CanvasEdit } from './editorActions'

// Authored contrast sets: progressively omitted roles, repair, truncation,
// discourse particles and topic change. A provider may guess a plausible
// wrong index. Check the actual edit, not the word choice in a response.
const scene: Scene = {
  selectedId: 'mi',
  rooms: [
    { hash: 'study', name: '书房' },
    { hash: 'living', name: '客厅' },
  ],
  items: [
    { id: 'mi', name: '米家智能台灯', typeKey: 'mijia_desk_lamp', room: '客厅', rotation: 0 },
    { id: 'desk', name: '书房书桌', typeKey: 'desk', typeName: '书桌', room: '书房', rotation: 180 },
    {
      id: 'lamp',
      name: '书房台灯',
      typeKey: 'desk_lamp',
      typeName: '智能台灯',
      room: '书房',
      rotation: 0,
      supportedBy: 'desk',
    },
    { id: 'table', name: '茶几', typeKey: 'table', room: '客厅', rotation: 0 },
    { id: 'purifier', name: '空气净化器', typeKey: 'purifier', room: '书房', rotation: 0 },
  ],
}
const left: WorkFocus = {
  id: 'lamp',
  selection: 'mi',
  place: { phase: 'blocked', anchorId: 'desk', relation: 'left', surface: 'floor' },
}
const fallback: CanvasEdit = { op: 'moveItem', item: 1, near: 3, relation: 'left' }

// Fixture order, a selection left on the canvas and the model's default
// index are independent. A unique description should have the same meaning
// after a reload, regardless of any of them.
function* permutations<T>(rows: T[]): Generator<T[]> {
  if (!rows.length) {
    yield []
    return
  }
  for (const [i, row] of rows.entries()) {
    for (const tail of permutations(rows.filter((_, j) => i !== j))) yield [row, ...tail]
  }
}

it('重排物品、重开对话、换默认选中项后，完整描述与省略句都按稳定身份落地', () => {
  const prompt = '把书桌上的台灯放到左侧的地板上'
  const reply = '嗯，就书桌右边的地上吧'
  let combinations = 0
  for (const items of permutations(scene.items)) {
    for (const selectedId of [undefined, ...items.map((i) => i.id)]) {
      const before = { ...scene, selectedId }
      const after = { ...before, items }
      const request = workForTurn(before, prompt)
      const resumed = decodeFocus(JSON.parse(JSON.stringify(request)))
      const follow = workForTurn(after, reply, resumed)
      for (const [phrase, state, direction] of [
        [prompt, request, 'left'],
        [reply, follow, 'right'],
      ] as const) {
        const edit = groundCanvasEdit(after, phrase, fallback, state?.id, [], state)
        expect([items[edit.item! - 1]?.id, items[edit.near! - 1]?.id, edit.relation, edit.onFloor]).toEqual([
          'lamp',
          'desk',
          direction,
          true,
        ])
      }
      const ambiguous = '把台灯挪到茶几上'
      const work = workForTurn(after, ambiguous)
      expect(() => groundCanvasEdit(after, ambiguous, fallback, work?.id, [], work)).toThrow(/哪盏灯|多件/)
      combinations++
    }
  }
  expect(combinations).toBe(720)
}, 15000)

function next(text: string, state: WorkFocus = left, edit: CanvasEdit = fallback) {
  const focus = workForTurn(scene, text, state)
  return groundCanvasEdit(scene, text, edit, focus?.id, [], focus)
}

describe('日常口语中省略和改口', () => {
  it('只谈摆放或旋转时保留未完成的对象和落点，继续时按当前场景复核', () => {
    let focus: WorkFocus | undefined = left
    for (const prompt of [
      '继续讨论原来的摆放要求，先聊聊布局原则',
      '为什么不能移动',
      '解释一下旋转的影响',
      '能不能换到右侧？',
      '你没有记忆吗，说了是书房台灯',
    ]) {
      focus = workForTurn(scene, prompt, focus)
      expect(focus).toMatchObject(left)
    }
    expect(next('书房里书桌左侧的地板', focus)).toMatchObject({ item: 3, near: 2, relation: 'left', onFloor: true })
  })
  it.each([
    ['把台灯挪到茶几上', { op: 'moveItem', item: 1, onto: 4 }],
    ['把台灯挪到书桌左侧的地板上', { op: 'moveItem', item: 3, near: 2, relation: 'left' }],
    ['把台灯顺时针旋转90度', { op: 'updateItem', item: 3, rotation: 90 }],
  ] as const)('提案不能替代用户从同类物品中做选择 %s', (prompt, edit) => {
    const current = { ...scene, selectedId: 'other' }
    const work = workForTurn(current, prompt)
    expect(() => groundCanvasEdit(current, prompt, edit, work?.id, [], work)).toThrow(/哪盏灯|多件/)
  })
  it('移动中来源房间独立于目标房间，模型提议错误的灯时按用户给的来源定位', () => {
    const prompt = '把书房的台灯挪到客厅茶几上'
    expect(next(prompt, left, { op: 'moveItem', item: 1, onto: 4 })).toMatchObject({ item: 3, onto: 4 })
  })
  it.each([
    '换一个，空气净化器，书桌右边吧',
    '空气净化器，书桌右边',
    '换一个 空气净化器 书桌右侧',
    '空气净化器在书桌右侧摆放',
  ])('换对象时省略移动动词 %s', (text) => {
    const edit = next(text, left, { op: 'moveItem', item: 5, near: 2, relation: 'right' })
    expect(edit).toMatchObject({ op: 'moveItem', item: 5, near: 2, relation: 'right' })
    expect(edit.onFloor).not.toBe(true)
  })
  it.each([
    '接下来换一个，书房里那个净化空气的小家伙，往……',
    '我想把那个除灰的小家伙靠近，嗯…',
    '换一个，那个过滤空气的小玩意，向…',
    '先换那个小玩意 向呃',
  ])('半句停在方向词也要允许换主体 %s', (prompt) => {
    const first = workForTurn(scene, prompt, left)
    expect(first).toBeUndefined()
    const reply = '要把空气净化器挪到哪里？'
    const selected = discussionFocus(scene, prompt, reply, 5, first)
    expect(selected).toMatchObject({ id: 'purifier' })
    const focus = workForTurn(scene, '就书桌右边吧', selected, [{ user: prompt, assistant: reply }])
    expect(focus).toMatchObject({ id: 'purifier', place: { anchorId: 'desk' } })
    expect(focus?.place?.surface).toBeUndefined()
    expect(workForTurn(scene, '再往……', left)).toMatchObject({ id: 'lamp' })
  })
  it.each([
    '把书房里那个净化空气的小家伙顺时针旋转90度',
    '把那个除灰的小东西转九十度',
    '把那个净化空气的小家伙向右转90度',
  ])('新描述让模型提供旋转主体，不能用上轮台灯代替 %s', (prompt) => {
    const edit: CanvasEdit = { op: 'updateItem', item: 5, degrees: 90 }
    for (const prior of [left, undefined]) {
      const f = workForTurn(scene, prompt, prior)
      expect(f).toBeUndefined()
      expect(groundCanvasEdit(scene, prompt, edit, f?.id, [], f)).toMatchObject({ item: 5, rotation: 90 })
    }
  })
  it('旋转新描述时房间也要吻合，纯续句仍沿用刚刚提到的物品', () => {
    const edit: CanvasEdit = { op: 'updateItem', item: 1, degrees: 90 }
    expect(() => next('书房里看书用的那个旋转90度', left, edit)).toThrow()
    for (const q of ['旋转180度', '那再顺时针旋转九十度', '把它转90度']) {
      expect(next(q, left, edit)).toMatchObject({ item: 3 })
    }
  })
  const fragments = ['……', '，嗯……', '，呃……', '，呃，那个……', '... 额，这个。', '、那个', ' 嗯，呃…']
  it.each(fragments)('按实际模型两轮回复重放，停顿后回到原始主体 %s', (end) => {
    const prompt = '嗯，帮我把书房里那个净化空气的小家伙挪到' + end
    const answer = '要把空气净化器挪到哪里？'
    const history = [{ user: prompt, assistant: answer }]
    const pause = workForTurn(scene, prompt, left)
    const referenced = discussionFocus(scene, prompt, answer, 5, pause)
    expect(referenced).toMatchObject({ id: 'purifier', inferred: true })
    const restored = decodeFocus(JSON.parse(JSON.stringify(referenced)))
    const reply = '嗯，就书桌右边吧'
    const follow = workForTurn(scene, reply, restored, history)
    const edit: CanvasEdit = { op: 'moveItem', item: 5, near: 2, relation: 'right', onFloor: true }
    expect(follow).toMatchObject({ id: 'purifier', place: { anchorId: 'desk', relation: 'right' } })
    expect(groundCanvasEdit(scene, reply, edit, follow?.id, history, follow)).toMatchObject({
      item: 5,
      near: 2,
      relation: 'right',
    })
    expect(() => groundCanvasEdit(scene, reply, { ...edit, item: 1 }, follow?.id, history, follow)).toThrow()
  })
  it('丢失或未确认的指代，不能拿旧选中项顶替，无论模型猜的是哪件', () => {
    const user = '把那个吸灰的挪到……'
    const history = [{ user, assistant: '你说的是哪件物品？' }]
    const follow = workForTurn(scene, '就书桌右侧吧', undefined, history)
    expect(follow).toBeUndefined()
    for (const item of [1, 5]) {
      expect(() =>
        groundCanvasEdit(
          scene,
          '就书桌右侧吧',
          { op: 'moveItem', item, near: 2, relation: 'right' },
          follow?.id,
          history,
          follow,
        ),
      ).toThrow()
    }
    expect(workForTurn(scene, '把我选中的放到书桌上', undefined, history)).toMatchObject({ id: 'mi' })
    expect(workForTurn(scene, '空气净化器挪到书桌右侧', undefined, history)).toMatchObject({ id: 'purifier' })
  })
  it('没有对话证据时，不能把模型提议的物品悄悄改成画布默认选中的物品', () => {
    const text = '那就放在书桌右边'
    const candidate = workForTurn(scene, text)
    expect(() =>
      groundCanvasEdit(
        scene,
        text,
        { op: 'moveItem', item: 5, near: 2, relation: 'right' },
        candidate?.id,
        [],
        candidate,
      ),
    ).toThrow()
  })
  it('追问不能把用户限定在书房的设备换成客厅设备', () => {
    expect(discussionFocus(scene, '把书房里看书用的那个挪到……', '米家智能台灯放哪里？', 1)).toBeUndefined()
  })
  it.each(['放到，呃，那个……', '把它挪到嗯……', '麻烦把它放在，呃……', '然后，那个……', '稍等一下'])(
    '话还没说完，不能猜一个位置 %s',
    (text) => {
      expect(() => next(text)).toThrow()
    },
  )
  it('换了一个口语描述的新物品，追问中点名后不被旧落点覆盖', () => {
    const prompt = '对了，把那个除灰的小家伙挪到……'
    const prior: WorkFocus = { ...left, place: { ...left.place!, phase: 'applied' } }
    const turn = workForTurn(scene, prompt, prior)
    expect(turn).toBeUndefined()
    const subject = discussionFocus(scene, prompt, '空气净化器要挪到哪里？', 5, turn)
    expect(subject).toMatchObject({ id: 'purifier', inferred: true })
    const follow = next('嗯，书桌右边吧', subject!, { op: 'moveItem', item: 5, near: 2, relation: 'right' })
    expect(follow).toMatchObject({ item: 5, near: 2, relation: 'right' })
    expect(follow.onFloor).not.toBe(true)
  })
  it('原来指的是那盏灯时，被打断的半句仍然保留对象', () => {
    const s = '接着把它挪到……'
    const turn = workForTurn(scene, s, left)
    expect(turn).toMatchObject({ id: 'lamp' })
    expect(discussionFocus(scene, s, '空气净化器要挪到哪里？', 5, turn)).toBeUndefined()
  })
  it.each([
    '请帮我把书桌上的那盏灯移到书桌左侧的地板上',
    '那麻烦把它挪到书桌左边地上吧',
    '书桌左边，地上',
    '嗯，就左边地上吧',
    '左边，嗯，地上',
    '地上就行',
    '呃……左边',
    '桌子左边',
  ])('从完整指令到只补一个条件 %s', (s) => {
    expect(next(s)).toMatchObject({ item: 3, near: 2, relation: 'left', onFloor: true })
  })
  it.each([
    '右边，不对，左边',
    '右边，啊不，左侧的地上',
    '那摆在右侧，哦说反了，左边',
    '我是说左边，不是右边',
    '移到右边——改成左边',
  ])('区分口误、否定与最后更正 %s', (s) => {
    expect(next(s)).toMatchObject({ item: 3, near: 2, relation: 'left', onFloor: true })
  })
  it.each([
    '往右还是左？',
    '左边或者右边',
    '放到右侧还是左侧',
    '挪到……',
    '帮我把书房台灯挪到',
    '放哪合适',
    '那张桌子上的灯？',
    '别动，放着吧',
    '等一下我还没说完',
    '你先听我说',
    '如果我想往右移动该怎么弄',
  ])('停顿、讨论、二选一与撤回授权不修改 %s', (s) => {
    expect(() => next(s)).toThrow()
  })
  it('省略宾语后给出地点仍由上一轮已辨认的物品继续', () => {
    const first = workForTurn(scene, '麻烦把书房台灯移到……')
    expect(first?.id).toBe('lamp')
    expect(next('嗯，就书桌右侧的地上吧', first)).toMatchObject({ item: 3, near: 2, relation: 'right', onFloor: true })
  })
  it('地点片段不允许把上轮的单件意图换成另一种编辑或开关', () => {
    for (const edit of [
      { op: 'control', item: 3, value: true, capability: 'on' },
      { op: 'addItem', name: '多余灯', typeKey: 'desk_lamp', x: 10, y: 12 },
      { op: 'selection', action: 'move', items: [1, 2, 3], dx: 10 },
    ] as CanvasEdit[])
      expect(() => next('就左侧地上吧', left, edit)).toThrow()
  })
  it('“再往右一点儿”仍是相对调整，不应变成重新放到桌子右侧', () => {
    expect(next('嗯，再往右一点儿吧', left, { op: 'moveItem', item: 1, dx: 10 })).toMatchObject({ item: 3, dx: 10 })
  })
  it('多张桌子不能从未知的新对象继承旧的茶几或书桌', () => {
    expect(() => next('把米家智能台灯放回桌上')).toThrow(/桌|位置/)
    expect(next('那把米家智能台灯放到客厅茶几上')).toMatchObject({ item: 1, onto: 4 })
  })
})
describe('只答地点时保留上一条澄清里的临时指代', () => {
  const user = '嗯，帮我把书房里那个净化空气的小家伙挪到，呃……'
  const assistant = '要把空气净化器挪到哪里？'
  const history = [{ user, assistant }]
  const prior = discussionFocus(scene, user, assistant, 5)
  const move: CanvasEdit = { op: 'moveItem', item: 5, roomIndex: 1 }
  it.each(['客厅', '那就客厅吧', '嗯，就客厅里'])('明确的目标房间可以替代方向 %s', (answer) => {
    const work = workForTurn(scene, answer, prior, history)
    expect(work).toMatchObject({ id: 'purifier', inferred: true, place: { phase: 'requested', roomHash: 'living' } })
    expect(groundCanvasEdit(scene, answer, move, work?.id, history, work)).toEqual({
      op: 'moveItem',
      item: 5,
      roomIndex: 2,
    })
    expect(() => groundCanvasEdit(scene, answer, fallback, work?.id, history, work)).toThrow()
  })
  it('旧焦点、无可见提问、选中项改变、改口撤回均不能由房间名触发操作', () => {
    for (const [location, ref, turns] of [
      [scene, left, history],
      [scene, prior, [{ user, assistant: '你想放到哪里？' }]],
      [{ ...scene, selectedId: 'desk' }, prior, history],
      [scene, prior, [{ user: '帮我把空气净化器挪到，算了', assistant: '这条指令未执行。' }]],
    ] as const) {
      const work = workForTurn(location, '客厅', ref, [...turns])
      expect(work?.place).toBeUndefined()
      expect(() => groundCanvasEdit(location, '客厅', move, work?.id, [...turns], work)).toThrow()
    }
  })
})
