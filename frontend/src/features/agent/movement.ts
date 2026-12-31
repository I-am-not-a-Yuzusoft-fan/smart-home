import type { MoveRequest } from './client.ts'
import { normalizeDistances } from './distance.ts'

import { isTableLamp as lamp, isTable as table } from '../plan/tabletop'
export type Target = { id: string; name: string; typeKey: string; room?: string; typeName?: string }
export type Turn = { user: string; assistant: string }
type Placement = { move: MoveRequest; ask?: never; continued: boolean } | { ask: string; move?: never }
export const compact = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/^\$layout\s+/, '')
    .replace(/[\s,，。！!、]/g, '')
const stopTopic = /算了|不要|不用|别动|先别|取消|撤回|撤销|不必|换个话题|不移|不挪|不放|不搬|别移|暂时不/

// Consume longer names first. “小书房” is one label, whereas “小书房和书房”
// mentions both. Include empty rooms: an empty scoped result is meaningful.
export function mentionedRoomLabels(
  phrase: string,
  labels: (string | null | undefined)[],
  itemNames: string[] = [],
): string[] {
  const text = compact(phrase)
  const names = new Set(labels.map((name) => compact(name ?? '')).filter(Boolean))
  // A moved item's full name may contain its old room. Scan left to right
  // so a longer room at the same offset wins over a shorter suffix, but
  // “客厅里那盏书房台灯” still designates a lamp currently in 客厅.
  const words = [...names, ...itemNames.map(compact)]
    .filter((w) => w && text.includes(w))
    .sort((a, b) => b.length - a.length)
  const found = new Set<string>()
  for (let i = 0; i < text.length && words.length; ) {
    const word = words.find((w) => text.startsWith(w, i))
    if (word && names.has(word)) found.add(word)
    i += word?.length ?? 1
  }
  return [...found]
}
export const placeVerb =
  /(?:转移|移动|挪动|搬动|摆放|放置|换到|换至|移|挪|搬|摆|放|搁)(?:一下|一挪)?(?:过去|到|至|去|在)?/
// “移动净化器到阳台” and “净化器移动到阳台” carry the same roles.
// A verb inside the name, e.g. 人体移动传感器, is part of the object.
export function splitPlacement(s: string, items: Target[]) {
  const names = items
    .flatMap((i) => [i.name, i.typeName].filter((v): v is string => !!v).map(compact))
    .filter((v) => placeVerb.test(v))
  const op = Array.from(s.matchAll(new RegExp(placeVerb.source, 'g'))).find(
    (m) =>
      !names.some((n) => {
        const at = s.lastIndexOf(n, m.index)
        return at >= 0 && at + n.length > m.index
      }),
  )
  if (!op) return
  const left = s.slice(0, op.index)
  const right = s.slice(op.index + op[0].length)
  if (!/(?:到|至|在|去|过去)$/.test(op[0]) && !matchingItems(left, items).length) {
    const tail = /^(.+?)(?:到|至|在|去)(.+)$/.exec(right)
    if (tail) return { source: left + tail[1], dest: tail[2] }
  }
  return { source: left, dest: right }
}
const deskWord = /茶几|茶桌|咖啡桌|矮桌|书桌|写字台|办公桌|桌面|桌子|桌上|那张|这张/
const lampWord = /台灯|床头灯|盏灯|那盏|这盏|小米|米家|mijia|homekit/
const onTop = /上(?:面|边|头)?(?:去|来)?(?:吧|呀|哈|就行|好了|可以了)?$|桌面(?:去|吧)?$/
const choice = (i: Target) => [i.room, i.name].filter(Boolean).join(' · ')
const choices = (a: Target[]) =>
  a
    .slice(0, 4)
    .map((i) => '「' + choice(i) + '」')
    .join('、')
export const named = (s: string, items: Target[]) => {
  const found = items.filter((i) => i.name && s.includes(compact(i.name)))
  return found.filter(
    (i) => !found.some((o) => compact(o.name) !== compact(i.name) && compact(o.name).includes(compact(i.name))),
  )
}

// Match the two sides separately. A destination's room must never narrow the
// lamp, and a selected ceiling light must never mask an explicitly named lamp.
function candidates(side: 'lamp' | 'table', phrase: string, items: Target[]) {
  const pool = items.filter((i) => (side === 'lamp' ? lamp(i.typeKey) : table(i.typeKey)))
  const rooms = items.filter((i) => i.room && phrase.includes(compact(i.room)))
  const matches = rooms.length ? pool.filter((i) => rooms.some((r) => r.room === i.room)) : pool
  if (side === 'lamp') {
    if (/米家|小米|mijia/.test(phrase)) return matches.filter((i) => i.typeKey === 'mijia_desk_lamp')
    if (/homekit|苹果/.test(phrase)) return matches.filter((i) => i.typeKey === 'homekit_desk_lamp')
  }
  const byName = named(phrase, matches)
  if (byName.length) return byName
  if (side === 'table') {
    if (/茶几|茶桌|咖啡桌|矮桌/.test(phrase)) return matches.filter((i) => i.typeKey === 'table')
    if (/书桌|办公桌|写字台/.test(phrase)) return matches.filter((i) => i.typeKey === 'desk')
  }
  return matches
}

// Only prior user references can fill a missing slot. A model answer, selected
// ceiling light, unrelated topic or cancelled turn is never an object binding.
function placementHistory(history: Turn[], items: Target[]) {
  let source = '',
    base = '',
    pending = false
  for (const { user, assistant } of history.slice(-4).reverse()) {
    const text = compact(user)
    if (stopTopic.test(text) || /已拒绝|已取消|已撤回|已停止/.test(assistant)) break
    const op = splitPlacement(text, items)
    const left = op?.source ?? text
    const right = op?.dest ?? text
    const lamps = named(
      left,
      items.filter((i) => lamp(i.typeKey)),
    )
    const mentioned = lamps.length > 0 || lampWord.test(left)
    const desk =
      deskWord.test(right) ||
      named(
        right,
        items.filter((i) => table(i.typeKey)),
      ).length > 0
    if (!mentioned && !desk && !/移动|移过去|挪过去|放上去|那张|那盏|这盏|能放|位置|为什么|^它/.test(text)) break
    if (!base && desk) base = right
    if (
      !source &&
      mentioned &&
      (lamps.length || /米家|小米|mijia|homekit/.test(left) || candidates('lamp', left, items).length === 1)
    )
      source = left
    if (op && desk && editInstruction(user) && !/已在画布|已移动|可说「撤回|已在「/.test(assistant)) pending = true
  }
  return { source, base, pending }
}

export function resolvePlacement(
  prompt: string,
  items: Target[],
  selectedId?: string,
  history: Turn[] = [],
): Placement | undefined {
  const s = compact(prompt)
  if (
    !editInstruction(prompt) ||
    stopTopic.test(s) ||
    /晚点|待会|明天|每天|提醒|定时|以后|再说|稍后|假如|考虑|打算|想问|请问|大概|怎么样|行不行|[么呢]$|上方|旁边|旁侧|左边|右边|左侧|右侧|靠墙|墙角|角落|[上下左右]\d|^(\$(?!layout))/.test(
      s,
    )
  )
    return
  const op = splitPlacement(s, items)
  const past = placementHistory(history, items)
  let left = op?.source ?? ''
  let right = op?.dest ?? ''
  const complement = !op && past.pending && s.length <= 36
  if (complement) {
    if (
      /开|关|调|亮|功率|控制|温度|定时|提醒|旋转|删除|换掉|改名|谁|几[点个]|多少|在哪|读|查询|看|检查|状态|介绍|说说|聊天|耗电|颜色|型号/.test(
        s,
      )
    )
      return
    if (/灯|盏|米家|小米|homekit/.test(s) || named(s, items).some((i) => lamp(i.typeKey))) left = s
    else if (deskWord.test(s) || named(s, items).some((i) => table(i.typeKey))) right = s
    else return
  }
  if (!op && !complement) return
  const shorthand =
    /^(?:就|再|现在|可以|那|请|帮我|把它|那就)*(?:放上去|放那儿|放那里|移过去|挪过去|搬过去|放过去|移上去)(?:吧|呀)?$/.test(
      s,
    )
  if (
    !complement &&
    !shorthand &&
    (!onTop.test(right) || (!deskWord.test(right) && !named(right, items).some((i) => table(i.typeKey))))
  )
    return
  if (/(?:新建|添加|新增|买|画|设计|生成|布置|创建|装一|加一)/.test(left) || /一[盏个]灯|一盏台灯/.test(right)) return
  const clicked = items.find((i) => i.id === selectedId)
  const sourceNames = named(left, items)
  const explicit = sourceNames.length > 0 || lampWord.test(left) || /灯|homekit/.test(left)
  const useSelection = /选中|点选|选的/.test(left)
  if (
    !explicit &&
    !useSelection &&
    !/^(?:就是|就|现在|再|请|继续|帮我|请你|麻烦|给我|把|将|它|这个|这件|那个|那就|直接|这款)*$/.test(left)
  )
    return
  const dest = !right || shorthand ? past.base : right
  if (!dest) return
  const from = explicit ? left : useSelection ? '' : past.source
  const tables = candidates('table', dest, items)
  const lamps = from
    ? candidates('lamp', from, items)
    : clicked && lamp(clicked.typeKey)
      ? [clicked]
      : items.filter((i) => lamp(i.typeKey))
  const overhead = /主灯|吊灯|吸顶灯|天花灯/.test(left)
  const other =
    sourceNames.find((i) => !lamp(i.typeKey)) ??
    (overhead
      ? (items.find(
          (i) => i.typeKey === 'ceiling_light' && (!i.room || left.includes(i.room) || i.id === selectedId),
        ) ?? items.find((i) => i.typeKey === 'ceiling_light'))
      : undefined)
  if (overhead && !other)
    return { ask: '主灯通常是吸顶灯，不能摆上桌面。想放哪盏台灯？' + choices(items.filter((i) => lamp(i.typeKey))) }
  if (other || (useSelection && clicked && !lamp(clicked.typeKey))) {
    const picked = other ?? clicked!
    return {
      ask:
        '「' +
        picked.name +
        '」' +
        (picked.typeKey === 'ceiling_light' ? '是吸顶灯，' : '') +
        '不能摆上桌面。你想放哪盏台灯？' +
        choices(items.filter((i) => lamp(i.typeKey))),
    }
  }
  if (tables.length !== 1) {
    const job = lamps.length === 1 ? '把「' + lamps[0].name + '」放到' : '放到'
    return {
      ask: tables.length
        ? job + '哪张桌子？' + choices(tables)
        : '我没有找到这张桌子。' + (choices(items.filter((i) => table(i.typeKey))) || '可以先在画布上添加茶几或书桌。'),
    }
  }
  if (lamps.length !== 1)
    return {
      ask:
        '你想把哪盏灯放到「' +
        choice(tables[0]) +
        '」上？' +
        (choices(lamps) || '没有找到对应的台灯，可以让我看一下画布。'),
    }
  return {
    move: { itemId: lamps[0].id, ontoId: tables[0].id, dx: 0, dy: 0 },
    continued: complement || (!explicit && !!from),
  }
}

// Only an explicit correction undoes an edit. Never interpret questions or negations as undo.
export function isAgentUndo(prompt: string) {
  const text = prompt
    .normalize('NFKC')
    .replace(/\s|[。！!，,]/g, '')
    .replace(/^(?:请|麻烦)?(?:帮我)?/, '')
  if (/^(取消|错了|不合适|不对|有误)$/.test(text)) return false
  const command =
    /^(?:撤销|撤回|回退|还原|取消)(?:(?:刚才|刚刚|上一次|上一步|这一次|这次|当前)的?)?(?:操作|导入|绘图|绘制|画图|移动|修改|渲染|编辑|户型|布局)?(?:吧|一下)?$/
  const feedback =
    /^(?:你|刚才|刚刚)?(?:这个|这次|这张图|这张户型图|这个户型|刚才|这一步)?(?:画|绘制|移|挪|摆|放|导入|移动|位置|布局|户型)?(?:的|得)?(?:不对|不合适|错了|有误)(?:了|吧|一下|重新来|(?:请|帮我)?撤回|(?:请|帮我)?撤销)?$/
  return command.test(text) || feedback.test(text)
}
export function editInstruction(text: string) {
  return !/(?<!识)别|不要|不用|不想|不能|不移|取消|撤销|撤回|如果|假设|建议|如何|怎么|能否|是否|可不可以|可以吗|[?？吗]|先不|暂不|什么|为什么|能不能|有没有|不该|不应|不准|不会|讨论|讲解|举例|解释|不对|怎么样|行不行|先别|不必|多少|看看|暂时不|提醒|明天|待会|稍后|[“”「」"]/.test(
    text,
  )
}

export function isMovement(prompt: string) {
  return /移|挪|搬|摆|放|搁|转运|靠|贴墙|推|拉到|拖|换到|[向往朝偏][上下左右前后]|前进|后退|[左右上下][侧边角]|\b(move|place|nudge|shift|put)\b/i.test(
    prompt,
  )
}

export function matchingItems(text: string, items: Target[]) {
  const s = compact(text)
  const exact = named(s, items)
  const pool = exact.length ? exact : items.filter((i) => i.typeName && s.includes(compact(i.typeName)))
  const scoped = pool.filter((i) => i.room && s.includes(compact(i.room)))
  return scoped.length ? scoped : pool
}
const directionOf = (s: string) =>
  s.replace(/然后|之后|前面说的|一下|上次|上回|上轮|接下来/g, '').match(/[左右上下前后]/g)
const small = /一点|一丁点|稍微|稍稍|一些|一丢丢|小幅|轻轻|微调/
const distance = /\d+(?:\.\d+)?cm/g
export function moveCommand(prompt: string, items: Target[], selectedId?: string): MoveRequest {
  const placement = resolvePlacement(prompt, items, selectedId)
  if (placement?.move) return placement.move
  if (placement?.ask) throw Error(placement.ask)
  const s = compact(normalizeDistances(prompt))
  if (!editInstruction(prompt) || /[+-]\d/.test(s))
    throw Error('请明确要移动的物品、方向和距离，例如“茶几向右移动 30 厘米”。')
  const matches = matchingItems(prompt, items)
  const referring =
    /它|这件|这个|选中|刚才那个|当前物品/.test(s) || /^(请|再|继续|然后|那就|就)*[往向朝]?[左右上下前后]/.test(s)
  const selection = !matches.length && referring ? items.filter((i) => i.id === selectedId) : matches
  if (selection.length !== 1) throw Error('请指定一件物品，重名时可以加上房间。')
  return displacement(s.replace(compact(selection[0].name), ''), selection[0].id)
}

function displacement(s: string, itemId: string): MoveRequest {
  if (/[+-]\d/.test(s)) throw Error('请用方向和正数表示位移。')
  const direction = directionOf(s)
  const n = s.match(distance)
  if (direction?.length !== 1 || n?.length !== 1) throw Error('一次请指定一个方向和距离，例如“把茶几向右移 30 厘米”。')
  const value = Number.parseFloat(n[0])
  if (!Number.isFinite(value) || value < 0.1 || value > 5000) throw Error('请将距离控制在 0.1 至 5000 厘米。')
  const d = direction[0]
  return {
    itemId,
    dx: d === '左' ? -value : d === '右' ? value : 0,
    dy: d === '上' || d === '前' ? -value : d === '下' || d === '后' ? value : 0,
  }
}

// Independently check explicit subject, direction and distance. A verified
// semantic target (room, wall, landmark) has its own checks in spatialIntent.
export function verifyModelMove(
  prompt: string,
  items: Target[],
  selectedId: string | undefined,
  move: MoveRequest,
  history: Turn[] = [],
) {
  if (!editInstruction(prompt)) throw Error('这句是讨论或取消，画布保持原样。')
  const placement = resolvePlacement(prompt, items, selectedId, history)
  if (placement?.ask) throw Error(placement.ask)
  if (placement?.move || move.ontoId) {
    if (placement?.move?.itemId === move.itemId && placement.move.ontoId === move.ontoId && !move.dx && !move.dy) return
    throw Error('需要核对要摆放的灯和目标桌面。')
  }
  const s = compact(normalizeDistances(prompt))
  const names = matchingItems(prompt, items)
  const referred = /它|选中|这件|这个|^(?:请|再|继续|然后|那就|就)*[往向朝]?[左右上下前后]/.test(s)
  if (
    !isMovement(prompt) ||
    !items.some((i) => i.id === move.itemId) ||
    names.length > 1 ||
    (names.length === 1 && names[0].id !== move.itemId) ||
    (!names.length && referred && selectedId !== move.itemId)
  )
    throw Error(names.length > 1 ? '有多件同名物品，请补充房间。' : '我还没有确认要移动的那件物品。')
  verifyDisplacement(names.length ? s.replace(compact(names[0].name), '') : s, move, !!names.length || referred)
}

// Role resolution and distance verification are independent. Once a unique
// subject is proven, an old support is not a second candidate for the move.
export function verifyDisplacement(motion: string, move: MoveRequest, resolved = true) {
  const s = compact(normalizeDistances(motion))
  const explicit = s.match(distance)
  if (explicit && /[左右上下前后]/.test(s) && resolved) {
    const exact = displacement(s, move.itemId)
    if (
      exact.itemId !== move.itemId ||
      exact.ontoId !== move.ontoId ||
      Math.abs(exact.dx - move.dx) > 0.01 ||
      Math.abs(exact.dy - move.dy) > 0.01
    )
      throw Error('建议的位移与指定的方向或距离不一致。')
  }
  const directions = directionOf(s)
  if (!explicit && (small.test(s) || /[往向朝偏][左右上下前后]/.test(s))) {
    if (small.test(s) && Math.hypot(move.dx, move.dy) > 30) throw Error('小幅微调不应超过 30 厘米。')
    if (directions?.length === 1) {
      const dir = directions[0]
      const horizontal = /[左右]/.test(dir)
      const [forward, cross] = horizontal ? [move.dx, move.dy] : [move.dy, move.dx]
      if (cross !== 0 || forward * (/[左上前]/.test(dir) ? -1 : 1) <= 0) throw Error('微调的方向与请求不一致。')
    }
  }
}
