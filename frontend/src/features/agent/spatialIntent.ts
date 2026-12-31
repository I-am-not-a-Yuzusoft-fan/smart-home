import { spokenPlacement, withdrawnRequest } from './spokenTurn'
import type { CanvasEdit } from './editorActions'
import type { SpatialRelation } from './client'
import { normalizeDistances, requestedRotation, rotationSubject } from './distance'
import { isTable, isTableObject } from '../plan/tabletop'
import {
  compact,
  editInstruction,
  isMovement,
  matchingItems,
  named,
  placeVerb,
  resolvePlacement,
  splitPlacement,
  verifyDisplacement,
  verifyModelMove,
  type Turn,
} from './movement'

import {
  groundLevel,
  inNamedRoom,
  landmarkItems,
  namesTable,
  roomsIn,
  sourceLamps,
  surfaceSubject,
  type Scene,
} from './sceneReferences'
import { describePlace, placeFor, type WorkFocus } from './workMemory'
export { decodeFocus, type WorkFocus } from './workMemory'
const chosen = /选中|点选|选的那|点的这/
const passed = /算了|别动|先别|换个话题|取消|撤销|撤回|停下/
const assent = /^(?:对|对的|好|好的|是|是的|没错|嗯|就这样|就这么做|可以|确认|执行|确定)[。！!]*$/
const alternatives = /.+还是|或者|以及|同时|分别|然后再|再把/
const explicitAmount = (text: string) => /\d+(?:\.\d+)?cm/i.test(normalizeDistances(text))
const relative = /往|朝|向|再|一点|稍微|微调/
const directions: [RegExp, SpatialRelation][] = [
  [/右下(?:角|方|边)?|下右角/, 'bottomRight'],
  [/左下(?:角|方|边)?|下左角/, 'bottomLeft'],
  [/右上(?:角|方|边)?|上右角/, 'topRight'],
  [/左上(?:角|方|边)?|上左角/, 'topLeft'],
  [/右(?:边|侧|手|方)/, 'right'],
  [/左(?:边|侧|手|方)/, 'left'],
  [/上方|上侧|前面|前方/, 'above'],
  [/下方|下侧|后面|后方/, 'below'],
  [/旁|边上|附近|挨着|紧邻/, 'beside'],
  [/中间|中央|中心/, 'center'],
]
const direction = (text: string) => directions.find(([re]) => re.test(text))?.[1]
// An omitted subject can continue the last discussion. A new description
// that has no exact catalogue match needs the model to resolve it first.
const implicitSource =
  /^(?:我想|顺便|对了|这次|刚才|原来|之前|同一|那就|还是|那|就是|就|把|将|它|[这那]一?[盏个台件把张只扇座组辆块面](?:灯|设备|物品)?|再|请|帮我|请你|麻烦|接着|继续|然后|现在|直接|往|向|朝|偏|左|右|上|下|前|后|一点儿?|一丁点儿?|点儿?|吧|啊|呀|稍微|微调|一下|还要|让|给我|靠墙|贴墙|\d+(?:\.\d+)?(?:cm|厘米|公分|米))*$/
const wall = /靠墙|贴墙|挨着墙|贴着墙|墙边|墙角|角落|角的墙|角靠墙/
const rotationCommand = /旋转|转到|转动|时针|转.*[度°圈]|rotate|turn /i

// Verbless two-part instructions have separate noun phrases. Only split
// when the first names an object and the second describes a location.
// "书房里，书桌右边" is one location, "净化器，书桌右边" has two roles.
function placementClauses(scene: Scene, text: string) {
  const s = compact(text)
  const verb = splitPlacement(s, scene.items)
  if (verb) return verb
  const open = /(?:往|向|靠近|改为|改成|换成)$/.exec(s)
  if (open) return { source: s.slice(0, open.index), dest: '' }
  if (!direction(s) && !groundLevel(s) && !wall.test(s)) return
  for (const sep of text.matchAll(/[,，、。\s]+/g)) {
    const source = compact(text.slice(0, sep.index))
    const dest = compact(text.slice(sep.index + sep[0].length))
    if (!source || !dest || (!direction(dest) && !groundLevel(dest) && !wall.test(dest))) continue
    if (!matchingItems(source, scene.items).length && !surfaceSubject(scene, source)) continue
    if (landmarkItems(scene, dest).length || scene.rooms.some((r) => r.name && dest.includes(compact(r.name))))
      return { source, dest }
  }
}
// Match the mover, its current support and the destination independently.
// A destination-only follow-up supplies no new subject.
function roles(scene: Scene, text: string, work?: WorkFocus) {
  const s = compact(text)
  const verb = placementClauses(scene, text)
  const turning = !verb && rotationCommand.test(text)
  const fragment = !verb && !turning && (!!direction(s) || groundLevel(s)) && !relative.test(s)
  const [source, dest] = verb ? [verb.source, verb.dest] : fragment ? ['', s] : [s, '']
  const carried = surfaceSubject(scene, source)
  const explicit = chosen.test(source)
  const exact = inNamedRoom(scene, source, matchingItems(source, scene.items))
  const family = !carried && !explicit && (verb || turning) ? sourceLamps(scene, source) : undefined
  const subject = carried?.matches ?? family ?? exact
  const id = subject.length === 1 ? subject[0].id : work?.id
  const support = scene.items.find((i) => i.id === id)?.supportedBy
  const previous = id && id === work?.id ? work?.place?.anchorId : undefined
  const anchors = landmarkItems(scene, dest, carried ? support : (previous ?? support)).filter(
    (i) => !subject.some((a) => a.id === i.id),
  )
  const namedRooms = roomsIn(scene, dest)
  const implicit = implicitSource.test(turning ? compact(rotationSubject(text)) : source)
  const described = !!(verb || turning) && !explicit && !carried && !subject.length && !implicit
  const landmark = anchors.length === 1 ? anchors[0] : undefined
  // Resolve names first. Spatial words inside a user-chosen name (e.g.
  // “左侧书桌”) are not directions and do not veto an explicit tabletop.
  const names = [landmark?.name, ...namedRooms.map((r) => r.name)]
    .filter((name): name is string => !!name)
    .sort((a, b) => b.length - a.length)
  const location = names.reduce((phrase, name) => phrase.replace(compact(name), '◦'), dest)
  const corner = direction(location)
  const conflict = /左(?:侧|边|手边|方)/.test(location) && /右(?:侧|边|手边|方)/.test(location)
  return {
    source,
    dest,
    location,
    conflict,
    subject,
    family,
    explicit,
    implicit,
    described,
    anchors,
    landmark,
    namedRooms,
    corner,
    verb: !!verb,
    carried,
    floor: groundLevel(location),
  }
}

export function focusForTurn(scene: Scene, text: string, prior?: WorkFocus) {
  if (passed.test(text)) return
  const { subject, carried, described } = roles(scene, text)
  if (chosen.test(text)) return scene.selectedId
  if (subject.length || carried) return subject.length === 1 ? subject[0].id : undefined
  // A question about moving or rotating does not replace an outstanding
  // task. A new instruction with its own subject must resolve independently.
  if (described && editInstruction(text)) return
  if (prior) {
    if (scene.selectedId && scene.selectedId !== prior.selection && scene.selectedId !== prior.id)
      return scene.selectedId
    return scene.items.find((i) => i.id === prior.id)?.id
  }
  return scene.selectedId
}

const index = (scene: Scene, id: string | undefined) => scene.items.findIndex((i) => i.id === id) + 1
type Destination = Pick<CanvasEdit, 'onto' | 'near' | 'relation' | 'againstWall' | 'roomIndex' | 'onFloor'>
function explicitDestination(
  scene: Scene,
  text: string,
  work?: WorkFocus,
  resolved = roles(scene, text, work),
): Destination | undefined {
  const { anchors, landmark, namedRooms, corner, dest, location, subject, carried, floor, conflict } = resolved
  if (anchors.length > 1 || namedRooms.length > 1) throw Error('有多个同名的目标位置，请补充房间或点出参照物。')
  if (conflict) throw Error('需要确定一个最终的位置。')
  if (!dest || explicitAmount(location)) return
  if (work?.lostAnchor && !landmark && !namedRooms.length && (corner || floor))
    throw Error('上次的物品或参照位置已变化。要移到哪件家具旁边？')
  if (!landmark && namesTable(dest) && (floor || corner || wall.test(dest)))
    throw Error('没有在指定房间找到这张桌子。请核对参照物所在的房间。')
  const againstWall = wall.test(location)
  const mover = scene.items.find((i) => i.id === (subject[0]?.id ?? work?.id))
  const prior = describePlace(scene, work)
  if (
    mover &&
    isTableObject(mover.typeKey) &&
    landmark &&
    isTable(landmark.typeKey) &&
    !floor &&
    !corner &&
    !againstWall &&
    /(?:上(?:面|头)?|桌面)(?:去|来|吧|呀|好了|就行)?$/.test(dest)
  ) {
    return { onto: index(scene, landmark.id) }
  }
  const support = mover?.supportedBy
  const inferred =
    !landmark &&
    !namedRooms.length &&
    !againstWall &&
    (floor || carried || prior?.anchor) &&
    (!corner || ['left', 'right', 'beside', 'above', 'below'].includes(corner))
      ? carried
        ? index(scene, support)
        : prior?.anchor || index(scene, support)
      : undefined
  const near = landmark ? index(scene, landmark.id) : inferred
  const continuation = near && near === prior?.anchor
  const surface =
    floor || (!namedRooms.length && prior?.surface === 'floor' && !!near && near === prior.anchor)
      ? { onFloor: true }
      : {}
  if (near && (corner || againstWall || floor)) {
    return {
      near,
      relation: corner ?? (floor && continuation ? prior?.relation : undefined) ?? 'beside',
      againstWall,
      ...surface,
    }
  }
  if (!near && namedRooms.length === 1) {
    return { roomIndex: scene.rooms.indexOf(namedRooms[0]) + 1, relation: corner, againstWall, ...surface }
  }
  if (!near && (againstWall || floor || (corner && /Left|Right|center/.test(corner)))) {
    if (!corner && !againstWall && floor) {
      const same = scene.rooms.filter((r) => r.name && r.name === mover?.room)
      if (same.length === 1) return { roomIndex: scene.rooms.indexOf(same[0]) + 1, onFloor: true }
      throw Error('要放在哪个房间的地面上？')
    }
    return { relation: corner, againstWall, ...surface }
  }
}

// A short answer names a constraint on an outstanding request. Re-resolve
// both roles in the current household instead of accepting the selection,
// old model ordinals, or objects mentioned in the assistant's question.
function roomClarification(
  scene: Scene,
  text: string,
  history: Turn[],
  prior?: WorkFocus,
): { edit: CanvasEdit; id: string; inferred?: boolean } | { ask: string } | undefined {
  if (!editInstruction(text)) return
  const s = compact(text)
  const rooms = scene.rooms.filter((r) => {
    if (!r.name) return false
    const at = s.indexOf(compact(r.name))
    return (
      at >= 0 &&
      /^(?:就|就是|是|选|要|用|那就|那就选)?$/.test(s.slice(0, at)) &&
      /^(?:里|里面|边|那边)?的?(?:[那这]一?[个件盏张台把]|那一个)?(?:吧|啊|呀)?$/.test(
        s.slice(at + compact(r.name).length),
      )
    )
  })
  if (!rooms.length) return
  const last = history.at(-1)
  const ask = { ask: '这里只确定了房间。要移动哪件物品，放到哪里？' }
  if (rooms.length !== 1) return { ask: '有同名的房间，请在画布上点选要调整的物品。' }
  if (
    !last ||
    !editInstruction(last.user) ||
    passed.test(last.user) ||
    withdrawnRequest(last.user) ||
    /已(?:移动|取消|停止|撤销|撤回|拒绝|执行|完成)|可说「撤回/.test(last.assistant)
  )
    return ask
  const request = spokenPlacement(last.user)
  if (
    request.choice ||
    alternatives.test(request.text) ||
    /定时|明天|稍后|晚点|不要|不用|顺便|一起|先别|取消|暂停|删除|绑定|新增|添加|创建|打开|关闭/.test(request.text)
  )
    return ask
  const original = roles(scene, request.text)
  if (!original.verb || original.explicit || original.conflict) return ask
  const room = rooms[0]
  const label = compact(room.name ?? '')
  const { subject, anchors } = original
  // A visible clarification can carry a colloquial name across a pause.
  // Require the original item to be identifiable and the next call to
  // agree. A silent selection change invalidates this weaker evidence.
  const inferred =
    request.incomplete &&
    original.described &&
    prior?.inferred &&
    (scene.selectedId === prior.selection || scene.selectedId === prior.id)
      ? discussionFocus(scene, request.text, last.assistant, index(scene, prior.id))
      : undefined
  let mover = subject.length === 1 ? subject[0] : inferred ? scene.items.find((i) => i.id === inferred.id) : undefined
  let anchor = original.landmark
  let dest: Destination | undefined
  // An unfinished sentence can establish the mover, but never a destination.
  if (request.incomplete && mover && !original.dest && !/[盏张件台把]/.test(s.slice(s.indexOf(label) + label.length))) {
    dest = { roomIndex: scene.rooms.indexOf(room) + 1 }
  } else {
    if (!original.dest || !/[?？]|哪|多件|多个|同名|选择|指明|补充|区分|明确|具体/.test(last.assistant)) return ask
    if (subject.length > 1 && anchors.length <= 1 && !/[这那]一?张/.test(s)) {
      const matches = subject.filter((i) => i.room === room.name)
      if (matches.length !== 1)
        return {
          ask: matches.length
            ? '这个房间还有多件符合描述的物品，请告诉我具体名字。'
            : '这个房间没有符合刚才描述的物品。要移动哪件？',
        }
      mover = matches[0]
    } else if (mover && anchors.length > 1 && !/[这那]一?盏/.test(s)) {
      const matches = anchors.filter((i) => i.room === room.name)
      if (matches.length !== 1) return { ask: '在这个房间还不能唯一确定参照物。请告诉我具体名字。' }
      anchor = matches[0]
    } else return ask
    if (!mover || mover.id === anchor?.id) return ask
    try {
      dest = explicitDestination(scene, request.text, undefined, {
        ...original,
        subject: [mover],
        anchors: anchor ? [anchor] : [],
        landmark: anchor,
      })
    } catch {
      return ask
    }
  }
  if (!mover || !dest) return ask
  return { id: mover.id, inferred: inferred?.inferred, edit: { op: 'moveItem', item: index(scene, mover.id), ...dest } }
}

// Restore descriptive slots from the contiguous *user* conversation after
// upgrading an old tab. Neither assistant prose nor stored text is authority
// to resume an edit. The current message still has to request one.
function previousSubject(scene: Scene, prior: WorkFocus | undefined, history: Turn[]) {
  if (prior?.place) return prior
  for (const { user, assistant } of history.slice(-4).reverse()) {
    if (passed.test(user) || /已取消|已撤回|已拒绝|已停止/.test(assistant)) break
    const r = roles(scene, user)
    if (r.carried && r.subject.length === 1 && r.verb && editInstruction(user)) {
      const id = r.subject[0].id
      if (prior && prior.id !== id && !r.carried.tables.some((t) => t.id === prior.id)) break
      return { id, selection: prior?.selection ?? scene.selectedId }
    }
    if (r.subject.length || (!r.dest && !isReferenceCorrection(user))) break
  }
  return prior
}

export function isReferenceCorrection(text: string) {
  return (
    !placeVerb.test(text) &&
    /记忆|忘记|还记得|记不记得|我说的|我指的|说了是|刚说过|说过了|弄错了|认错了|不是.+[是指]/.test(text)
  )
}

// A clarification without a resolved ID is a missing subject. The next
// location fragment cannot borrow whatever the editor still has selected.
function unresolvedSubject(scene: Scene, history: Turn[]) {
  const last = history.at(-1)
  if (!last) return false
  const previous = spokenPlacement(last.user)
  if (!previous.incomplete) return false
  const r = roles(scene, previous.text)
  return r.described || (r.verb && !r.explicit && r.subject.length !== 1 && !r.implicit)
}

// The state describes the user's request, not a model-generated future
// action. A guarded tool receipt is the only transition to "applied".
export function workForTurn(
  scene: Scene,
  text: string,
  prior?: WorkFocus,
  history: Turn[] = [],
): WorkFocus | undefined {
  const utterance = spokenPlacement(text)
  text = utterance.text
  const choice = roomClarification(scene, text, history, prior)
  if (choice)
    return 'edit' in choice
      ? {
          id: choice.id,
          inferred: choice.inferred,
          selection: scene.selectedId,
          place: placeFor(scene, choice.edit, 'requested'),
        }
      : undefined
  const previous = previousSubject(scene, prior, history)
  const r = roles(scene, text)
  if (!previous && !r.subject.length && !r.explicit && r.implicit && unresolvedSubject(scene, history)) return
  const id = focusForTurn(scene, text, previous)
  if (!id) return
  const work: WorkFocus = { id, selection: scene.selectedId }
  if (previous?.id === id) {
    if (describePlace(scene, previous)) work.place = previous.place
    else if (previous.place?.anchorId || previous.lostAnchor) work.lostAnchor = true
  }
  if (!chosen.test(text) && !r.subject.length) {
    if (previous?.id === id && previous.inferred) work.inferred = true
    if (!previous || (previous.id === id && previous.passive)) work.passive = true
  }
  if (!editInstruction(text) || isReferenceCorrection(text) || utterance.choice || utterance.incomplete) return work
  if (!r.dest || alternatives.test(text)) return work
  try {
    const dest = explicitDestination(scene, text, work)
    if (dest) {
      work.place = placeFor(scene, { op: 'moveItem', item: index(scene, id), ...dest }, 'requested')
      delete work.lostAnchor
    }
  } catch {
    /* Ambiguity belongs to the clarification turn, never a guessed target. */
  }
  return work
}

// The provider can link an informal description to a visibly named
// object while asking a question. This does not change the selection,
// issue an offer or overwrite a verified user reference.
export function discussionFocus(
  scene: Scene,
  text: string,
  reply: string,
  n: number,
  work?: WorkFocus,
): WorkFocus | undefined {
  const item = scene.items[n - 1]
  if (!Number.isSafeInteger(n) || !item || passed.test(text) || !item.name || !reply.includes(item.name)) return
  const r = roles(scene, spokenPlacement(text).text)
  if (
    r.explicit ||
    r.carried ||
    r.subject.length ||
    r.dest ||
    (r.verb && r.implicit) ||
    work?.place ||
    work?.id === item.id
  )
    return
  const rooms = roomsIn(scene, r.source)
  if (rooms.length && !rooms.some((room) => room.name === item.room)) return
  const names = named(compact(reply), scene.items)
  if (names.length !== 1 || names[0].id !== item.id) return
  return { id: item.id, selection: scene.selectedId, inferred: true }
}

function currentSubject(scene: Scene, mention: ReturnType<typeof roles>, model: number | undefined, focus?: string) {
  const { subject, source, explicit, implicit, described } = mention
  if (mention.family && !subject.length) throw Error('该位置没有找到匹配的台灯，请核对房间和设备。')
  if (mention.family && subject.length > 1) {
    const choices = subject.slice(0, 4).map((i) => [i.room, i.name].filter(Boolean).join(' · '))
    throw Error('你想把哪盏灯作为这次的操作对象？' + choices.join('、'))
  }
  if (subject.length > 1) throw Error('有多件同名物品，请补充房间。')
  if (subject.length === 1) return index(scene, subject[0].id)
  if (explicit) return index(scene, scene.selectedId)
  if (implicit && focus) return index(scene, focus)
  if (described) {
    const candidate = itemAt(scene, model)
    const rooms = roomsIn(scene, source)
    if (rooms.length && !rooms.some((r) => r.name === candidate.room))
      throw Error('建议调整的物品和你说的房间不符，请核对物品名称。')
  } else if (!focus && /它|这件|这盏|那盏|那个|这个/.test(source))
    throw Error('还没有确定你说的物品，请点选或说出名字。')
  return model
}
function itemAt(scene: Scene, n?: number) {
  const item = scene.items[(n ?? 0) - 1]
  if (!item) throw Error('这件物品已不在当前画布，请重新点选。')
  return item
}

// Validate the proposal against the live scene. Never translate a question,
// rejected review or unscoped acknowledgement into an operation.
export function groundCanvasEdit(
  scene: Scene,
  text: string,
  edit: CanvasEdit,
  focus?: string,
  history: Turn[] = [],
  memory?: WorkFocus,
): CanvasEdit {
  const speech = spokenPlacement(text)
  text = speech.text
  if (speech.incomplete) throw Error('我会保留刚才说的物品，等你补完后再动。')
  const q = compact(text)
  if (assent.test(q)) throw Error('没有可续接的摆放方案。请告诉我这次要调整的位置。')
  const mentioned = roles(scene, text, memory)
  if ((speech.choice || mentioned.conflict) && (mentioned.dest || isMovement(text)))
    throw Error('有几种可能的位置，请告诉我最终选哪一处。')
  if (isReferenceCorrection(text)) throw Error('我会记住你刚才指的是哪件物品，不把澄清当作新的操作。')
  const movingOne =
    edit.op === 'moveItem' ||
    (edit.op === 'updateItem' &&
      (edit.x != null || edit.y != null || edit.roomIndex != null) &&
      !edit.name &&
      edit.rotation == null &&
      !edit.wall) ||
    (edit.op === 'selection' && edit.action === 'move' && edit.items?.length === 1 && !edit.walls?.length)
  const choice = roomClarification(scene, text, history, memory)
  if (choice) {
    if ('ask' in choice) throw Error(choice.ask)
    if (!movingOne) throw Error('刚才只讨论了物品的位置，不能执行其他操作。')
    if (choice.inferred && (edit.item ?? edit.items?.[0]) !== choice.edit.item)
      throw Error('刚才讨论的物品和这次建议调整的对象不同。请告诉我你指的是哪一件。')
    return choice.edit
  }
  const singleRequest =
    mentioned.verb &&
    (!!mentioned.carried || mentioned.subject.length === 1) &&
    !!mentioned.dest &&
    !alternatives.test(text) &&
    !/新增|添加|创建|新建|画一|一并|一起|选区|批量|同时|一组|复制/.test(q)
  const followup =
    !!memory?.place &&
    !!mentioned.dest &&
    !mentioned.subject.length &&
    !mentioned.verb &&
    !/新增|添加|创建|新建|画一|复制|旋转|删除|选区/.test(q)
  if ((singleRequest || followup) && !movingOne)
    throw Error('这是单件物品的摆放请求，不能改成批量编辑、新增、重命名或设备操作。')
  if (mentioned.carried && mentioned.subject.length !== 1) {
    const { description, tables } = mentioned.carried
    if (!mentioned.subject.length)
      throw Error(
        '当前画布中，' +
          (tables.length === 1 ? '「' + tables[0].name + '」' : '指定的桌子') +
          '上没有找到相符的' +
          description +
          '。请核对物品现在的位置。',
      )
    throw Error(
      '桌上有多件符合要求的物品，请告诉我是哪一件。' +
        mentioned.subject
          .slice(0, 4)
          .map((i) => [i.room, i.name].filter(Boolean).join(' · '))
          .join('、'),
    )
  }
  if (edit.op === 'addItem') {
    const named = roomsIn(scene, q)
    if (named.length > 1) throw Error('有多个目标房间，请指明要放在哪一间。')
    const roomIndex = named.length ? scene.rooms.indexOf(named[0]) + 1 : edit.roomIndex
    if (!edit.wall && roomIndex && !explicitAmount(text) && !/(坐标|[0-9][,， ]+\d)/.test(text)) {
      return {
        ...edit,
        roomIndex,
        x: undefined,
        y: undefined,
        relation: direction(q) ?? edit.relation,
        onFloor: groundLevel(mentioned.dest) || edit.onFloor,
        againstWall: wall.test(q) || edit.againstWall,
      }
    }
    return edit
  }
  const rotate =
    (edit.op === 'updateItem' && (edit.rotation != null || edit.degrees != null)) ||
    (edit.op === 'selection' && edit.action === 'rotate' && edit.items?.length === 1 && !edit.walls?.length)
  // A model-inferred subject and a passive UI selection are weak evidence.
  // Neither may silently substitute a different target for the proposal.
  if ((movingOne || rotate) && !mentioned.subject.length && !mentioned.explicit) {
    if (!memory && !focus && unresolvedSubject(scene, history) && mentioned.implicit)
      throw Error('我还没确定你说的物品。请告诉我名字，或点选后说“移动选中的物品”。')
    if (
      (memory?.inferred || memory?.passive) &&
      mentioned.implicit &&
      scene.items[(edit.item ?? edit.items?.[0] ?? 0) - 1]?.id !== memory.id
    )
      throw Error('刚才讨论的物品和这次建议调整的对象不同。请告诉我你指的是哪一件。')
  }
  if (rotate && rotationCommand.test(text) && !placeVerb.test(q)) {
    const n = currentSubject(scene, mentioned, edit.item ?? edit.items?.[0], focus)
    const i = itemAt(scene, n)
    const exact = requestedRotation(text, i.rotation)
    const rotation = exact ?? (edit.degrees != null ? (((i.rotation + edit.degrees) % 360) + 360) % 360 : edit.rotation)
    if (rotation === undefined || !Number.isFinite(rotation) || !editInstruction(text))
      throw Error('请补充旋转的方向和角度。')
    return { op: 'updateItem', item: n, rotation }
  }
  if (!movingOne) {
    if (edit.op === 'control' && /转移到|挪到|移到|移动到|放在|摆放|搬到|搬去/.test(q))
      throw Error('这是位置调整，不能替换为设备开关操作。')
    return edit
  }
  if (!editInstruction(text) || passed.test(text)) throw Error('这次没有执行移动，物品保持原位。')
  // For a location-only turn an old client may have saved the support
  // as its focus. Reconcile it against the user's own description first.
  const earlier = mentioned.described
    ? undefined
    : previousSubject(scene, memory ?? (focus ? { id: focus } : undefined), history)
  if (!mentioned.subject.length && earlier && !index(scene, earlier.id))
    throw Error('刚才那件物品已不在画布上。请重新指定物品。')
  const sourceId =
    mentioned.subject.length === 1 ? mentioned.subject[0].id : mentioned.explicit ? scene.selectedId : earlier?.id
  if (!mentioned.verb && mentioned.dest && !sourceId) throw Error('现在知道位置了，要移动哪件物品？')
  const item = currentSubject(scene, mentioned, edit.item ?? edit.items?.[0], sourceId)
  const target = itemAt(scene, item)
  // A proposed index is never evidence of a previously discussed placement.
  const work = sourceId && sourceId === target.id ? (memory?.id === sourceId ? memory : { id: sourceId }) : undefined
  const explicit = explicitDestination(scene, text, work)
  if (explicit && (isMovement(text) || (direction(q) && sourceId) || (mentioned.floor && sourceId))) {
    if ('near' in explicit && explicit.near === item)
      throw Error('我还没有区分开要移动的物品和参照物。请告诉我物品名称。')
    return { op: 'moveItem', item, ...explicit }
  }
  if (mentioned.floor) throw Error('需要确认要放到地板上的物品和它旁边的参照物。')
  const placement = resolvePlacement(text, scene.items, sourceId, history)
  if (placement?.ask) throw Error(placement.ask)
  if (placement?.move)
    return { op: 'moveItem', item: index(scene, placement.move.itemId), onto: index(scene, placement.move.ontoId) }
  if (
    !explicit &&
    /[向往朝偏][上下左右前后]/.test(q) &&
    (edit.op === 'updateItem' || edit.near || edit.roomIndex || edit.relation || edit.againstWall || edit.onto)
  )
    throw Error('这次是相对移动，请沿指定方向微调，不要改变房间或改为绝对坐标。')
  // A model can ground descriptions not in a fixed list of expressions.
  if (edit.op === 'moveItem' && (edit.near || edit.roomIndex || edit.againstWall || edit.relation)) {
    if (edit.near === item || explicitAmount(text)) throw Error('没有核对到指定的参照物或距离。')
    if (!isMovement(text) && !focus) throw Error('还需要确认要移动的物品和位置。')
    return { ...edit, item }
  }
  if (edit.op === 'updateItem' && !isMovement(text)) return { ...edit, item }
  if (edit.onto) throw Error('尚未核对到目标桌面。')
  if (edit.op === 'updateItem' && edit.x != null && edit.y != null) return { ...edit, item }
  const move = { itemId: target.id, dx: edit.dx ?? 0, dy: edit.dy ?? 0 }
  if ((mentioned.carried || mentioned.family) && mentioned.subject.length === 1) {
    if (!isMovement(text)) throw Error('请说明移动方向或目标位置。')
    const motion = mentioned.carried ? q.replace(mentioned.carried.base, '') : q
    verifyDisplacement(motion.replace(compact(target.name), ''), move)
  } else verifyModelMove(text, scene.items, focus ?? scene.selectedId, move, history)
  return { op: 'moveItem', item, dx: move.dx, dy: move.dy }
}

type PendingPlacement = {
  prompt: string
  itemId: string
  selection?: string
  current: () => boolean
  session: string
  until: number
  edit: CanvasEdit
}
// A plain “yes” may only continue one specific, reversible placement the user
// just asked for. Never recover execution authority from stored chat text.
export function carryProposal(
  scene: Scene,
  prompt: string,
  answer: string,
  focus: string | undefined,
  current: () => boolean,
  session: string,
): PendingPlacement | undefined {
  const i = scene.items.find((t) => t.id === focus)
  if (
    !i ||
    !editInstruction(prompt) ||
    !isMovement(prompt) ||
    !placeVerb.test(prompt) ||
    alternatives.test(prompt + answer) ||
    !/(确认|[?？吗])/u.test(answer) ||
    !/移|搬|挪|放|摆/.test(answer) ||
    !answer.includes(i.name) ||
    /未执行|不能|没有|无法|拒绝|失败|放不下/.test(answer)
  )
    return
  try {
    const loc = explicitDestination(scene, prompt)
    const echo = explicitDestination(scene, answer)
    const said = roles(scene, answer)
    const asked = roles(scene, prompt)
    if ([said, asked].some((r) => !r.carried && named(r.source, scene.items).some((a) => a.id !== i.id))) return
    if (said.subject.length !== 1 || said.subject[0].id !== i.id || asked.subject.some((a) => a.id !== i.id)) return
    if (/删除|清空|开启|打开|关闭|控制|绑定|执行命令|新增|创建|旋转|改名|定时/.test(answer)) return
    if (!loc || !echo || loc.relation !== echo.relation || !current()) return
    if (
      loc.againstWall !== echo.againstWall ||
      !!loc.onFloor !== !!echo.onFloor ||
      ('near' in loc ? loc.near : undefined) !== ('near' in echo ? echo.near : undefined)
    )
      return
    if ('roomIndex' in loc) {
      if (!('roomIndex' in echo) || loc.roomIndex !== echo.roomIndex) return
    } else if (said.namedRooms.some((r) => r.name !== (asked.landmark || i).room)) return
    if (!loc.relation && !('near' in loc) && !('roomIndex' in loc)) return
    return {
      prompt,
      itemId: i.id,
      selection: scene.selectedId,
      current,
      session,
      until: Date.now() + 60000,
      edit: { op: 'moveItem', item: index(scene, i.id), ...loc },
    }
  } catch {
    return
  }
}
export function acceptProposal(p: PendingPlacement | undefined, text: string, scene: Scene, session: string) {
  if (
    !p ||
    !assent.test(compact(text)) ||
    p.session !== session ||
    p.selection !== scene.selectedId ||
    Date.now() > p.until ||
    !p.current() ||
    index(scene, p.itemId) !== p.edit.item
  )
    return
  return p
}
