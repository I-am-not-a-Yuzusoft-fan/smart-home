import { ApiError, request, listItemStates, sendItemCommand, type Item } from '../../api/client.ts'
import { capturePlanGuard } from '../../api/planSession.ts'
import { randomId } from '../../lib/randomId.ts'
import { useLiveStore } from '../../store/liveState.ts'
import type { Landing } from './workMemory'
import type { AssistantScope } from './AgentProvider.tsx'
import { agentClient, checkedReceipt, type Draft, type RoomSpec, type SpatialRelation } from './client.ts'
import type { Turn } from './movement.ts'
import { groundCanvasEdit, type WorkFocus } from './spatialIntent.ts'
import { supportGraph } from './sceneReferences.ts'
import { isDirectMaterial } from '../plan/materials.ts'
import { prepareFiles } from './prepareFiles.ts'
import { partitionImport } from './importMaterials.ts'
import { correlateWalls, edges } from './vision.ts'
import type { InferenceInput } from './inference.ts'

export type CanvasEdit = {
  op:
    | 'draw'
    | 'addWall'
    | 'updateWall'
    | 'deleteWall'
    | 'addOpening'
    | 'updateOpening'
    | 'deleteOpening'
    | 'addItem'
    | 'updateItem'
    | 'deleteItem'
    | 'moveItem'
    | 'selection'
    | 'renameRoom'
    | 'clearRoomName'
    | 'deleteRoom'
    | 'control'
    | 'bindDevice'
  item?: number
  wall?: number
  roomIndex?: number
  opening?: number
  onto?: number
  near?: number
  relation?: SpatialRelation
  againstWall?: boolean
  onFloor?: boolean
  items?: number[]
  walls?: number[]
  action?: 'delete' | 'copy' | 'move' | 'rotate'
  name?: string
  kind?: string
  typeKey?: string
  capability?: string
  value?: string | number | boolean
  x?: number
  y?: number
  rotation?: number
  wallOffset?: number
  ax?: number
  ay?: number
  bx?: number
  by?: number
  arcExtent?: number
  thickness?: number
  offset?: number
  width?: number
  height?: number
  sill?: number
  dx?: number
  dy?: number
  degrees?: number
  room?: RoomSpec
  segments?: Draft['walls']
}
export type EditorReview = { kind: 'delete' | 'control'; details: string; apply: () => Promise<string> }
export type Attachment = { files: File[] } | { vision: InferenceInput; original?: File }
const at = <T>(values: T[], n?: number) => {
  const value = values[(n ?? 0) - 1]
  if (!value || !Number.isInteger(n)) throw Error('画布上没有对应的对象，未执行。')
  return value
}

export function describeItem(s: AssistantScope, i: Item) {
  const room = i.roomName || s.plan.rooms.find((r) => r.hash === i.roomHash)?.name
  return [room, i.name].filter(Boolean).join(' · ')
}

// Query and review must use the same live reading. A newly placed device
// may have missed the last socket snapshot. Never substitute a default.
export async function controlReading(itemId: string, capability: string, current: () => void) {
  const key = itemId + ':' + capability
  if (!useLiveStore.getState().states[key]) {
    const readings = await listItemStates(itemId)
    current()
    useLiveStore.getState().reconcileItemStates(itemId, readings)
  }
  return useLiveStore.getState().states[key]
}

async function control(
  s: AssistantScope,
  e: CanvasEdit,
  check: () => void,
  current: () => void,
): Promise<EditorReview> {
  const item = at(s.items, e.item)
  const cap = s.types
    .find((t) => t.key === item.typeKey)
    ?.capabilities.find((c) => c.key === e.capability && c.writable)
  const value = e.value
  if (
    item.kind !== 'device' ||
    !cap ||
    value === undefined ||
    (cap.type === 'bool' && typeof value !== 'boolean') ||
    (cap.type === 'number' &&
      (typeof value !== 'number' ||
        !Number.isFinite(value) ||
        value < (cap.min ?? -Infinity) ||
        value > (cap.max ?? Infinity))) ||
    (cap.type === 'enum' && !cap.options?.some((o) => o.value === value)) ||
    (cap.type === 'string' && typeof value !== 'string')
  )
    throw Error('这件设备不支持该功能或数值，请核对设备。')
  const key = item.id + ':' + cap.key
  const before = await controlReading(item.id, cap.key, current)
  current()
  const show = (v: unknown) =>
    typeof v === 'boolean'
      ? cap.key === 'locked'
        ? v
          ? '锁定'
          : '解锁'
        : v
          ? '开'
          : '关'
      : v == null
        ? '未知'
        : (cap.options?.find((o) => o.value === v)?.label ?? String(v)) + (cap.unit ?? '')
  const target = describeItem(s, item) + ' · ' + cap.name + ' ' + show(before?.value) + ' → ' + show(value)
  return {
    kind: 'control',
    details: target + '。可能影响真实设备，画布撤回不能还原设备状态。',
    apply: async () => {
      check()
      const live = useLiveStore.getState()
      if (!live.connected || live.states[key]?.ts !== before?.ts || live.states[key]?.value !== before?.value)
        throw Error('设备连接或状态已变化，请重新下达指令。')
      if (before?.source === 'timeout') throw Error('设备读数已超时，请同步后重新核对。')
      const requestId = randomId()
      const result = await sendItemCommand(
        item.id,
        { requestId, capabilityKey: cap.key, value, expectedUpdatedAt: before?.ts },
        true,
        s.user,
      )
      return '设备已执行 · ' + checkedReceipt(result, requestId, value, item.id, cap.key) + ' · ' + target
    },
  }
}

// Bind indexes, approval and writes to the same editor page and exact revision
// that the user shared. No model-supplied URL or ID ever becomes a request.
export function workingScene(s: AssistantScope) {
  const types = new Map(s.types.map((t) => [t.key, t]))
  const supports = supportGraph(s.items, types)
  return {
    rooms: s.plan.rooms,
    selectedId: s.selected?.id,
    items: s.items.map((i) => ({
      id: i.id,
      name: i.name,
      typeKey: i.typeKey,
      rotation: i.rotation,
      room: i.roomName || s.plan.rooms.find((r) => r.hash === i.roomHash)?.name,
      typeName: types.get(i.typeKey)?.name,
      x: i.x,
      y: i.y,
      supportedBy: supports.get(i.id) ?? undefined,
    })),
  }
}
const relationNames: Record<SpatialRelation, string> = {
  beside: '旁边',
  left: '左侧',
  right: '右侧',
  above: '上方',
  below: '下方',
  center: '中央',
  topLeft: '左上角',
  topRight: '右上角',
  bottomLeft: '左下角',
  bottomRight: '右下角',
}

export function editorSession(
  s: AssistantScope,
  signal: AbortSignal,
  full: boolean,
  remember?: (id: string, applied: boolean, edit?: CanvasEdit, to?: Landing) => void,
) {
  let committedOrUncertain = false
  const guard = capturePlanGuard()
  const { user, plan, items } = s
  const check = () => {
    signal.throwIfAborted()
    if (user.role !== 'admin' || !s.canEdit || !guard()) throw Error('当前画布或权限已变化，请核对后再操作。')
  }
  const client = full ? agentClient(user, true) : s.client
  const headers = {
    'X-Agent-Editor': '1',
    'X-Agent-User': user.id,
    'X-Agent-Home': user.householdId ?? '',
    'X-Agent-Access': user.accessRevision ?? '',
  }
  const write = async (
    action: () => Promise<unknown>,
    notice: string,
    keepSelection = false,
    focusId?: string,
    itemReceipt = false,
    landing?: Landing,
  ) => {
    check()
    try {
      const receipt = await action()
      committedOrUncertain = true
      if (itemReceipt && receipt && typeof receipt === 'object' && 'id' in receipt && typeof receipt.id === 'string') {
        const obj = receipt as Item
        focusId = obj.id
        const where = obj.roomName ? '「' + obj.roomName + '」' : ''
        notice +=
          ' · ' +
          where +
          '坐标（' +
          Math.round(obj.x) +
          '，' +
          Math.round(obj.y) +
          '）厘米，朝向 ' +
          Math.round(obj.rotation) +
          '°'
      }
    } catch (e) {
      if (e instanceof ApiError && e.status < 500) throw e
      committedOrUncertain = true
      await s.onApplied(true, keepSelection)
      throw Error('保存回执丢失，已重新读取户型。请核对画布，避免重复提交。')
    }
    await s.onApplied(false, keepSelection, focusId)
    if (focusId && landing) remember?.(focusId, true, undefined, landing)
    else if (focusId) remember?.(focusId, true)
    return notice + '。可说「撤回上一步」。'
  }
  const commitPlan = async (rev: number, draft: Draft, room?: RoomSpec, recommend = false) => {
    if (!draft.append && !s.canDraw) throw Error('已有户型不会被替换。可以直接编辑，或选择家具 JSON 追加。')
    check()
    let result = await client.previewPlan(rev, { ...draft, room })
    if (room) {
      if (!result.draft) throw Error('房间数据不完整，未写入。')
      draft = result.draft
    }
    if (recommend && !draft.items?.length && result.suggestedItems?.length) {
      draft = {
        ...draft,
        rooms: result.layout.names ?? undefined,
        items: result.suggestedItems.map(({ name, typeKey, roomHash, roomName, x, y, rotation }) => ({
          name,
          typeKey,
          roomHash,
          roomName,
          x,
          y,
          rotation,
        })),
      }
      check()
      result = await client.previewPlan(rev, draft)
    }
    if (!result.token) throw Error('未获得写入凭据。')
    const count = result.layout.objects?.length ?? 0
    return write(
      () => client.applyPlan(rev, draft, result.token),
      draft.append
        ? '已追加 ' + count + ' 件物品'
        : '已绘制 ' + result.rooms + ' 个房间' + (count ? '，放置 ' + count + ' 件物品' : ''),
    )
  }
  const attach = async (input: Attachment, prompt: string) => {
    check()
    const { revision, tools } = await client.dashboard()
    if (!full && (!tools.trace || !tools.enabled)) throw Error('本地导入需要在工具权限中开启识图建户。')
    if ('vision' in input) {
      const result = await client.infer(revision, input.vision, signal)
      if (result.tool === 'reply') return result.text
      if (result.tool !== 'layout') throw Error('模型没有返回户型方案。')
      const draft = result.draft
      let notice = '模型估算，尺寸和门窗请在画布中核对。'
      // The original File is used only by the local worker. Never replace
      // an intentional redesign, a named room or an existing furnishing plan.
      if (input.original && !draft.append && draft.walls.length && !draft.rooms?.length && !draft.items?.length) {
        const { width } = edges(draft.walls)
        const local = await prepareFiles([input.original], '总宽' + width + '厘米', s.version, signal).catch(
          () => undefined,
        )
        check()
        const alignment = local?.visual && correlateWalls(draft.walls, local.visual)
        if (alignment === 'correct' && local?.visual) {
          const fixed = { ...draft, walls: local.visual.walls }
          return (
            '原图墙线已校正，沿用模型估算总宽 ' + width + ' 厘米。请核对门窗。' + (await commitPlan(revision, fixed))
          )
        }
        notice =
          alignment === 'match'
            ? '原图墙线一致，实际尺寸请核对。'
            : '原图墙线未能充分核实，按模型估算绘制。请核对隔墙和门窗。'
      }
      return notice + (await commitPlan(revision, draft))
    }
    const task = await prepareFiles(input.files, prompt, s.version, signal)
    if (!full && task.draft.items?.length && !tools.import) throw Error('请在工具权限中启用导入房间与物品。')
    const { draft, scans, existing } = partitionImport(task.draft, s.types, s.items)
    const saved = draft
      ? (task.summary ? task.summary + ' ' : '') +
        (await commitPlan(revision, draft, undefined, (tools.import || full) && /智能布置|推荐家具/.test(prompt)))
      : '没有需要直接导入的普通物品或墙体，画布未更改。'
    if (!scans.length && !existing) return saved
    const notice = [
      saved,
      existing ? '清单中的 ' + existing + ' 件米家设备与现有物品同名，已跳过。请在详情中核对绑定。' : '',
      scans.length ? scans.length + ' 件米家设备待扫码，尚未添加。' : '',
    ]
      .filter(Boolean)
      .join(' ')
    return { notice, scans }
  }
  const edit = async (
    e: CanvasEdit,
    prompt: string,
    turns: Turn[] = [],
    focus?: string,
    memory?: WorkFocus,
  ): Promise<string | EditorReview> => {
    if (!full) throw Error('请先开启全程 AI。')
    check()
    e = groundCanvasEdit(workingScene(s), prompt, e, focus, turns, memory)
    if (e.item && (e.op === 'moveItem' || e.op === 'updateItem')) remember?.(at(items, e.item).id, false, e)
    const started = Date.now()
    let consumed = false
    const confirm = () => {
      if (consumed) throw Error('已处理本次确认，请勿重复提交。')
      consumed = true
      check()
      if (Date.now() - started > 60000) throw Error('本次确认已过期，请重新下达指令。')
    }
    const mutate = (
      path: string,
      method: string,
      body: unknown,
      notice: string,
      keep = false,
      confirmed = false,
      itemReceipt = false,
    ) =>
      write(
        () =>
          request(path, {
            method,
            headers: confirmed ? { ...headers, 'X-Agent-Confirm': '1' } : headers,
            body: body === undefined ? undefined : JSON.stringify(body),
          }),
        notice,
        keep || itemReceipt,
        undefined,
        itemReceipt,
      )
    const review = (details: string, path: string, body?: unknown): EditorReview => ({
      kind: 'delete',
      details,
      apply: async () => {
        confirm()
        return mutate(path, body === undefined ? 'DELETE' : 'POST', body, '已删除 · ' + details, false, true)
      },
    })
    const wall = (n = e.wall) => at(plan.walls, n)
    const item = (n = e.item) => at(items, n)
    const room = () => at(plan.rooms, e.roomIndex)
    const wallDescription = (n: number) => {
      const w = wall(n)
      const linked = items.filter((i) => i.wallId === w.id).map((i) => i.name)
      const holes = plan.openings.filter((o) => o.wallId === w.id)
      return (
        '墙 ' +
        n +
        '（' +
        w.ax +
        ', ' +
        w.ay +
        ' → ' +
        w.bx +
        ', ' +
        w.by +
        ' 厘米）' +
        (holes.length ? '，含 ' + holes.length + ' 处门窗' : '') +
        (linked.length ? '，连同挂墙物品 ' + linked.join('、') : '')
      )
    }
    const {
      ax,
      ay,
      bx,
      by,
      thickness,
      arcExtent,
      x,
      y,
      rotation,
      name,
      typeKey,
      kind,
      width,
      offset,
      height,
      sill,
      wallOffset,
    } = e
    const location = {
      nearId: e.near ? item(e.near).id : undefined,
      ontoId: e.onto ? item(e.onto).id : undefined,
      relation: e.relation,
      againstWall: e.againstWall,
      onFloor: e.onFloor,
    }
    switch (e.op) {
      case 'bindDevice':
        throw Error('当前请求与扫码绑定不匹配。没有发起扫码，也没有控制设备。')
      case 'control':
        return control(s, e, confirm, check)
      case 'draw':
        return commitPlan(
          (await client.dashboard()).revision,
          { version: s.version, automatic: true, walls: e.segments ?? [] },
          e.room,
        )
      case 'moveItem': {
        const move = {
          itemId: item().id,
          dx: e.dx ?? 0,
          dy: e.dy ?? 0,
          ...location,
          roomHash: e.roomIndex && !e.onto ? room().hash : undefined,
        }
        const { revision } = await client.dashboard()
        check()
        const result = await client.previewMove(revision, s.version, move)
        check()
        if ('unchanged' in result) {
          remember?.(move.itemId, true, e)
          if (e.onFloor && e.near && e.relation) {
            return (
              '「' +
              item().name +
              '」已在「' +
              item(e.near).name +
              '」' +
              relationNames[e.relation] +
              '的地面上，位置没有变化。'
            )
          }
          return result.unchanged
        }
        const moved = result.moves.find((m) => m.id === move.itemId)
        if (!moved) throw Error('未核对到要移动的物品，画布保持原样。')
        const toRoom = moved.roomName ? '「' + moved.roomName + '」' : ''
        const near = e.near ? '「' + item(e.near).name + '」' : ''
        const dest = e.onto
          ? '「' + item(e.onto).name + '」上'
          : near +
            (e.relation ? relationNames[e.relation] : '') +
            (e.againstWall ? '靠墙' : '') +
            (e.onFloor ? '的地面' : '')
        const extra = result.moves.filter((m) => m.id !== move.itemId).map((m) => m.name)
        const shift =
          move.dx || move.dy
            ? '，' +
              [
                move.dx ? (move.dx < 0 ? '向左' : '向右') + Math.abs(move.dx) + ' 厘米' : '',
                move.dy ? (move.dy < 0 ? '向上' : '向下') + Math.abs(move.dy) + ' 厘米' : '',
              ]
                .filter(Boolean)
                .join('、')
            : ''
        const text =
          '已移动 ' +
          moved.name +
          ' 到' +
          toRoom +
          dest +
          shift +
          '（坐标 ' +
          Math.round(moved.x) +
          '，' +
          Math.round(moved.y) +
          '）' +
          (extra.length ? '，一同移动了' + extra.join('、') : '')
        return write(
          () => client.applyMove(revision, s.version, move, result.token),
          text,
          true,
          move.itemId,
          false,
          moved,
        )
      }
      case 'addWall':
      case 'updateWall': {
        const add = e.op === 'addWall'
        return mutate(
          add ? '/api/walls' : '/api/walls/' + wall().id,
          add ? 'POST' : 'PATCH',
          { ax, ay, bx, by, thickness, arcExtent },
          add ? '已添加墙体' : '已更新墙体',
        )
      }
      case 'deleteWall':
        return review(wallDescription(e.wall!), '/api/walls/' + wall().id)
      case 'addOpening':
        return mutate(
          '/api/openings',
          'POST',
          { wallId: wall().id, kind, width, offset, height, sill },
          kind === 'door' ? '已添加门' : '已添加窗',
        )
      case 'deleteOpening':
      case 'updateOpening': {
        const opening = at(
          plan.openings.filter((o) => o.wallId === wall().id),
          e.opening,
        )
        const path = '/api/openings/' + opening.id
        if (e.op === 'deleteOpening')
          return review(
            '墙 ' + e.wall + ' 上的' + (opening.kind === 'door' ? '门' : '窗') + ' · 偏移 ' + opening.offset + ' 厘米',
            path,
          )
        return mutate(path, 'PATCH', { width, offset, height, sill }, '已更新门窗')
      }
      case 'addItem':
      case 'updateItem': {
        const add = e.op === 'addItem'
        if (add) {
          const t = s.types.find((t) => t.key === typeKey)
          if (!t) throw Error('当前家庭没有该物品类型。')
          if (!isDirectMaterial(t)) throw Error('添加米家设备需要先扫码确认设备身份。')
        }
        const body = {
          name,
          rotation,
          x: add ? (x ?? 0) : x,
          y: add ? (y ?? 0) : y,
          wallId: e.wall ? wall().id : undefined,
          wallOffset,
          roomHash: e.roomIndex && room().name ? room().hash : undefined,
          placement:
            add && !e.wall && (e.near || e.onto || (e.roomIndex && (x == null || y == null))) ? location : undefined,
        }
        return add
          ? mutate('/api/items', 'POST', { ...body, typeKey }, '已添加 ' + name, true, false, true)
          : mutate('/api/items/' + item().id, 'PATCH', body, '已更新 ' + item().name, true, false, true)
      }
      case 'deleteItem':
        return review(describeItem(s, item()), '/api/items/' + item().id)
      case 'renameRoom':
        return mutate('/api/rooms/' + encodeURIComponent(room().hash), 'PATCH', { name, kind }, '房间已命名为 ' + name)
      case 'clearRoomName':
        return review('房间名「' + room().name + '」', '/api/rooms/' + encodeURIComponent(room().hash))
      case 'deleteRoom': {
        const target = room()
        const exclusive = new Set(target.removableWallIds)
        if (!exclusive.size) throw Error('这个房间没有可单独拆除的墙。请指定要拆的墙，或只清除房间名称。')
        const walls = plan.walls.flatMap((w, i) => (exclusive.has(w.id) ? [i + 1] : []))
        if (walls.length !== exclusive.size) throw Error('房间边界已变化，请刷新户型。')
        const label = target.name ? '「' + target.name + '」' : '第 ' + e.roomIndex + ' 个房间'
        return review(
          label +
            '的 ' +
            walls.length +
            ' 面独立墙及房间设置。保留共用墙和独立家具。' +
            walls.map(wallDescription).join('、'),
          '/api/plan/selection',
          { action: 'delete', version: s.version, itemIds: [], wallIds: [...exclusive] },
        )
      }
      case 'selection': {
        const selectedItems = (e.items ?? []).map((n) => item(n))
        const selectedWalls = (e.walls ?? []).map((n) => wall(n))
        const points = [
          ...selectedItems,
          ...selectedWalls.flatMap((w) => [
            { x: w.ax, y: w.ay },
            { x: w.bx, y: w.by },
          ]),
        ]
        if (!points.length || !e.action) throw Error('选区为空。')
        const center = (key: 'x' | 'y') =>
          (Math.min(...points.map((p) => p[key])) + Math.max(...points.map((p) => p[key]))) / 2
        const body = {
          action: e.action,
          version: s.version,
          itemIds: selectedItems.map((i) => i.id),
          wallIds: selectedWalls.map((w) => w.id),
          degrees: e.degrees ?? 0,
          x: e.action === 'rotate' ? center('x') : (e.dx ?? 0),
          y: e.action === 'rotate' ? center('y') : (e.dy ?? 0),
        }
        if (e.action === 'delete')
          return review(
            [...(e.walls ?? []).map(wallDescription), ...selectedItems.map((i) => describeItem(s, i))].join('、'),
            '/api/plan/selection',
            body,
          )
        return mutate(
          '/api/plan/selection',
          'POST',
          body,
          '已' + { move: '移动', rotate: '旋转', copy: '复制' }[e.action] + '选区',
        )
      }
    }
  }
  return { attach, edit, mayExplain: () => !committedOrUncertain && guard() && !signal.aborted }
}
