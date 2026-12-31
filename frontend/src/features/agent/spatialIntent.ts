import type { CanvasEdit } from './editorActions'
import type { SpatialRelation } from './client'
import { normalizeDistances, requestedRotation } from './distance'
import { isTable, isTableLamp, isTableObject } from '../plan/tabletop'
import {
  compact,
  editInstruction,
  isMovement,
  matchingItems,
  named,
  placeVerb,
  resolvePlacement,
  splitPlacement,
  verifyModelMove,
  type Target,
  type Turn,
} from './movement'

type Scene = { items: (Target & { rotation: number })[]; rooms: { hash: string; name?: string }[]; selectedId?: string }
export type WorkFocus = { id: string; selection?: string }
export function decodeFocus(raw: unknown): WorkFocus | undefined {
  if (!raw || typeof raw !== 'object' || !('id' in raw) || typeof raw.id !== 'string' || !raw.id || raw.id.length > 80)
    return
  const selection =
    'selection' in raw && typeof raw.selection === 'string' && raw.selection.length <= 80 ? raw.selection : undefined
  return { id: raw.id, selection }
}
const chosen = /选中|点选|选的那|点的这/
const passed = /算了|别动|先别|换个话题|取消|撤销|撤回|停下/
const assent = /^(?:对|对的|好|好的|是|是的|没错|嗯|就这样|就这么做|可以|确认|执行|确定)[。！!]*$/
const alternatives = /还是|或者|以及|同时|分别|然后再|再把/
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
const wall = /靠墙|贴墙|挨着墙|贴着墙|墙边|墙角|角落|角的墙|角靠墙/
const mention = (s: string, items: Target[]) => {
  const matches = matchingItems(s, items)
  if (matches.length) return matches
  if (/书桌|写字台|办公桌/.test(s)) return items.filter((i) => i.typeKey === 'desk')
  if (/茶几|咖啡桌/.test(s)) return items.filter((i) => i.typeKey === 'table')
  return []
}
// Split only *explicit* names and positions. A semantic model proposal can
// still supply a room or landmark when the user uses another expression.
function roles(scene: Scene, text: string) {
  const s = compact(text)
  const verb = splitPlacement(s, scene.items)
  const [source, dest] = verb ? [verb.source, verb.dest] : direction(s) && !relative.test(s) ? ['', s] : [s, '']
  const subject = matchingItems(source, scene.items)
  const anchors = mention(dest, scene.items).filter((i) => !subject.some((a) => a.id === i.id))
  const namedRooms = scene.rooms.filter((r) => r.name && dest.includes(compact(r.name)))
  const explicit = chosen.test(source)
  const landmark = anchors.length === 1 && anchors[0]
  const corner = direction(dest)
  return { source, dest, subject, explicit, anchors, landmark, namedRooms, corner, verb: !!verb }
}
export function focusForTurn(scene: Scene, text: string, prior?: WorkFocus) {
  if (passed.test(text)) return
  const { subject } = roles(scene, text)
  if (chosen.test(text)) return scene.selectedId
  if (subject.length) return subject.length === 1 ? subject[0].id : undefined
  if (prior) {
    if (scene.selectedId && scene.selectedId !== prior.selection && scene.selectedId !== prior.id)
      return scene.selectedId
    return scene.items.find((i) => i.id === prior.id)?.id
  }
  return scene.selectedId
}
const index = (scene: Scene, id: string | undefined) => scene.items.findIndex((i) => i.id === id) + 1
function explicitDestination(scene: Scene, text: string) {
  const { anchors, landmark, namedRooms, corner, dest } = roles(scene, text)
  if (anchors.length > 1 || namedRooms.length > 1) throw Error('有多个同名的目标位置，请补充房间或点出参照物。')
  const againstWall = wall.test(dest)
  if (landmark && (corner || againstWall) && !explicitAmount(dest)) {
    return { near: index(scene, landmark.id), relation: corner ?? 'beside', againstWall }
  }
  if (!landmark && namedRooms.length === 1 && !explicitAmount(dest)) {
    return { roomIndex: scene.rooms.indexOf(namedRooms[0]) + 1, relation: corner, againstWall }
  }
  if (!landmark && !explicitAmount(dest) && (againstWall || (corner && /Left|Right|center/.test(corner))))
    return { relation: corner, againstWall }
}
function currentSubject(scene: Scene, text: string, model: number | undefined, focus?: string) {
  const { subject, source, explicit } = roles(scene, text)
  if (subject.length > 1) throw Error('有多件同名物品，请补充房间。')
  if (subject.length === 1) return index(scene, subject[0].id)
  if (explicit) return index(scene, scene.selectedId)
  const implicit =
    /^(?:那就|就是|就|把|将|它|这个|这件|那个|再|请|帮我|请你|麻烦|接着|继续|然后|现在|直接|往|向|朝|偏|左|右|上|下|前|后|一点|一丁点|稍微|微调|一下|还要|让|给我|靠墙|贴墙|\d+(?:\.\d+)?(?:cm|厘米|公分|米))*$/.test(
      source,
    )
  return implicit && focus ? index(scene, focus) : model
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
): CanvasEdit {
  const q = compact(text)
  if (assent.test(q)) throw Error('没有可续接的摆放方案。请告诉我这次要调整的位置。')
  if (edit.op === 'addItem') {
    const named = scene.rooms.filter((r) => r.name && q.includes(compact(r.name)))
    if (named.length > 1) throw Error('有多个目标房间，请指明要放在哪一间。')
    const roomIndex = named.length ? scene.rooms.indexOf(named[0]) + 1 : edit.roomIndex
    if (!edit.wall && roomIndex && !explicitAmount(text) && !/(坐标|[0-9][,， ]+\d)/.test(text)) {
      return {
        ...edit,
        roomIndex,
        x: undefined,
        y: undefined,
        relation: direction(q) ?? edit.relation,
        againstWall: wall.test(q) || edit.againstWall,
      }
    }
    return edit
  }
  const rotate =
    (edit.op === 'updateItem' && (edit.rotation != null || edit.degrees != null)) ||
    (edit.op === 'selection' && edit.action === 'rotate' && edit.items?.length === 1 && !edit.walls?.length)
  if (rotate && /旋转|转到|转动|时针|转.*[度°圈]|rotate|turn /i.test(text) && !placeVerb.test(q)) {
    const id = matchingItems(q, scene.items)
    if (id.length > 1) throw Error('要旋转哪一件同名物品？')
    const n = index(scene, id[0]?.id ?? focus) || edit.item || edit.items?.[0]
    const i = itemAt(scene, n)
    const exact = requestedRotation(text, i.rotation)
    const rotation = exact ?? (edit.degrees != null ? (((i.rotation + edit.degrees) % 360) + 360) % 360 : edit.rotation)
    if (rotation === undefined || !Number.isFinite(rotation) || !editInstruction(text))
      throw Error('请补充旋转的方向和角度。')
    return { op: 'updateItem', item: n, rotation }
  }
  const movement =
    edit.op === 'moveItem' ||
    (edit.op === 'updateItem' &&
      (edit.x != null || edit.y != null || edit.roomIndex != null) &&
      !edit.name &&
      edit.rotation == null &&
      !edit.wall) ||
    (edit.op === 'selection' && edit.action === 'move' && edit.items?.length === 1 && !edit.walls?.length)
  if (!movement) {
    if (edit.op === 'control' && /转移到|挪到|移到|移动到|放在|摆放|搬到|搬去/.test(q))
      throw Error('这是位置调整，不能替换为设备开关操作。')
    return edit
  }
  if (!editInstruction(text) || passed.test(text)) throw Error('这次没有执行移动，物品保持原位。')
  const mentioned = roles(scene, text)
  const sourceId = mentioned.subject.length === 1 ? mentioned.subject[0].id : focus
  const deskObject = scene.items.find((i) => i.id === sourceId)
  if (
    deskObject &&
    isTableObject(deskObject.typeKey) &&
    !isTableLamp(deskObject.typeKey) &&
    !/台灯|那盏|主灯/.test(mentioned.source) &&
    mentioned.verb &&
    /上(?:面|去)?(?:吧)?$|桌面$/.test(mentioned.dest) &&
    mentioned.landmark &&
    isTable(mentioned.landmark.typeKey)
  ) {
    return { op: 'moveItem', item: index(scene, sourceId), onto: index(scene, mentioned.landmark.id) }
  }
  const placement = resolvePlacement(text, scene.items, focus ?? scene.selectedId, history)
  if (placement?.ask) throw Error(placement.ask)
  if (placement?.move)
    return { op: 'moveItem', item: index(scene, placement.move.itemId), onto: index(scene, placement.move.ontoId) }
  const item = currentSubject(scene, text, edit.item ?? edit.items?.[0], focus)
  const target = itemAt(scene, item)
  const explicit = explicitDestination(scene, text)
  if (
    !explicit &&
    /[向往朝偏][上下左右前后]/.test(q) &&
    (edit.op === 'updateItem' || edit.near || edit.roomIndex || edit.relation || edit.againstWall || edit.onto)
  )
    throw Error('这次是相对移动，请沿指定方向微调，不要改变房间或改为绝对坐标。')
  if (explicit && (isMovement(text) || (direction(q) && focus))) {
    if ('near' in explicit && explicit.near === item)
      throw Error('参照物和要移动的物品不能是同一件，请告诉我移动哪一件。')
    return { op: 'moveItem', item, ...explicit }
  }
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
  verifyModelMove(text, scene.items, focus ?? scene.selectedId, move, history)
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
    if ([said.source, asked.source].some((s) => named(s, scene.items).some((a) => a.id !== i.id))) return
    if (said.subject.length !== 1 || said.subject[0].id !== i.id || asked.subject.some((a) => a.id !== i.id)) return
    if (/删除|清空|开启|打开|关闭|控制|绑定|执行命令|新增|创建|旋转|改名|定时/.test(answer)) return
    if (!loc || !echo || loc.relation !== echo.relation || !current()) return
    if (
      loc.againstWall !== echo.againstWall ||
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
