import { currentBuildHeaders, observeBuild, observeConfig } from './buildFence.ts'
import { fetchApi } from './planSession.ts'
import { accessSignal, expireSession } from './sessionBoundary.ts'

export type DeviceGrant = {
  itemId: string
  roomHash?: string
  control: boolean
  capabilities?: string[]
  start?: string
  end?: string
}

export type AccessPolicy = {
  restricted: boolean
  expiresAt?: string
  grants: DeviceGrant[]
}

export type PublicConfig = {
  buildId?: string
  agentEnabled?: boolean
  demo: boolean
  version: string
  channel: 'stable' | 'latest'
  registrationCodeRequired: boolean
}

// 与后端契约对齐的最小客户端。
// 只用浏览器原生 fetch：Cookie 由浏览器自动携带（同源代理），不碰 localStorage。

/** 会话用户，包含所属家庭组与管理员邀请码（仅管理员可见）。 */
export type SessionUser = {
  mijiaAvailable?: boolean
  panel?: boolean
  id: string
  username: string
  displayName: string
  role: 'admin' | 'member'
  householdId?: string | null
  householdName?: string
  inviteToken?: string
  accessRevision?: string
  timeZone?: string
  policy?: AccessPolicy
}

export type RegisterInput = {
  username: string
  password: string
  displayName?: string
  role: 'admin' | 'member'
  householdName?: string
  groupCode?: string
}

export type HouseholdMember = {
  panel?: boolean
  policy?: AccessPolicy
  id: string
  username: string
  displayName: string
  role: 'admin' | 'member'
}

/** 后端统一错误封套。 */
export type ApiErrorBody = { error: { code: string; message: string } }

/** 带错误码的请求失败，页面据此决定显示什么。 */
export class ApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

async function requestWithResponse<T>(
  path: string,
  init?: RequestInit,
): Promise<{ body: T; res: Response }> {
  // 写请求必须带这个头：后端拿它区分"同源页面发的"和"别的站点发起的"。
  // 跨站表单带不了自定义头，所以它挡得住 CSRF；同源 fetch 能原样带上。
  const method = (init?.method ?? 'GET').toUpperCase()
  const unsafe = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS'
  const signal = accessSignal()
  const { res, text } = await fetchApi(path, {
    credentials: 'same-origin',
    ...init,
    cache: 'no-store',
    signal: AbortSignal.any([signal, init?.signal ?? AbortSignal.timeout(unsafe ? 75_000 : 20_000)]),
    headers: {
      ...(unsafe ? { 'X-Requested-With': 'fetch' } : {}),
      ...(init?.body && !(init.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers,
      ...currentBuildHeaders(),
    },
  })
  signal.throwIfAborted()
  observeBuild(res.headers.get('X-App-Build'))
  if (res.status === 401 && !path.startsWith('/api/auth/') && !path.startsWith('/api/public/')) {
    expireSession()
  }
  if (res.status === 204) {
    return { body: undefined as T, res }
  }
  let body: unknown
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    throw new ApiError(res.status, 'BAD_RESPONSE', '服务响应异常，请重新读取数据。')
  }
  if (!res.ok) {
    const err = body as ApiErrorBody | null
    throw new ApiError(
      res.status,
      err?.error?.code ?? 'INTERNAL',
      err?.error?.message ?? `请求失败（HTTP ${res.status}）`,
    )
  }
  return { body: body as T, res }
}

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  return (await requestWithResponse<T>(path, init)).body
}

/** 取当前会话用户；未登录时抛 401 的 ApiError。 */
export const getMe = () => request<SessionUser>('/api/auth/me', { signal: AbortSignal.timeout(10_000) })

export const publicConfig = () => request<PublicConfig>('/api/public/config', { signal: AbortSignal.timeout(8000) }).then(observeConfig)

/** 用账号口令换会话 Cookie。 */
export const login = (username: string, password: string) =>
  request<SessionUser>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username, password }),
  })

/** 注册新账号（管理员自动建家庭并生成绑定码；普通成员注册后需先绑定家庭）。 */
export const register = (input: RegisterInput) =>
  request<SessionUser>('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify(input),
  })

/** 普通成员通过管理员生成的家庭绑定码加入对应家庭组。 */
export const bindHousehold = (inviteToken: string) =>
  request<SessionUser>('/api/household/bind', {
    method: 'POST',
    body: JSON.stringify({ inviteToken }),
  })

/** 管理员刷新家庭绑定码（旧绑定码立即失效）。 */
export const rotateInviteToken = () =>
  request<{ inviteToken: string }>('/api/household/invite-token/rotate', {
    method: 'POST',
  })

/** 列出当前家庭组内成员。 */
export const listHouseholdMembers = () =>
  request<HouseholdMember[]>('/api/household/members')

export const savePolicy = (id: string, policy: AccessPolicy) =>
  request<{ policy: AccessPolicy }>(`/api/household/members/${encodeURIComponent(id)}/policy`, {
    method: 'PUT', body: JSON.stringify(policy),
  })

export const issueVisit = (policy: AccessPolicy) =>
  request<{ inviteToken: string; expiresAt: string }>('/api/household/invites', {
    method: 'POST', body: JSON.stringify(policy),
  })

export const transferHome = (id: string) =>
  request<void>(`/api/household/members/${encodeURIComponent(id)}/transfer`, { method: 'POST' })

export const removeMember = (id: string) =>
  request<void>(`/api/household/members/${encodeURIComponent(id)}`, { method: 'DELETE' })

export const leaveHome = () => request<void>('/api/household/leave', { method: 'POST' })
export const logoutAll = () => request<void>('/api/auth/logout-all', { method: 'POST' })

/** 清除会话。 */
export const logout = () => request<void>('/api/auth/logout', { method: 'POST' })

/** 户型里的一个端点（单位厘米，原点左上角）。 */
export type Corner = { id: string; x: number; y: number }

/** 一面墙，两端坐标已由服务端 join 好。 */
export type Wall = {
  id: string
  aId: string
  bId: string
  ax: number
  ay: number
  bx: number
  by: number
  thickness: number
  /** 弧度（度），0 是直墙；半径与圆心由弦长和弧角反解，不落库。 */
  arcExtent: number
}

/** 整个户型。端点单列是因为两面墙共用一个端点。 */
export type PlanPoint = { x: number; y: number }

/**
 * 房间。几何**不存库**：后端每次从墙的闭环推导出来，哈希是多边形的身份，
 * 房间的名字挂在这个哈希上。所以墙一改，旧的命名自然失配——不会把
 * 「客厅」这个名字挂到别处的房间上。
 */
export type Room = {
  hash: string
  removableWallIds?: string[]
  ring: PlanPoint[]
  areaM2: number
  name?: string
  kind?: string
}

/**
 * 门窗：挂在墙上、沿墙定位。高度与离地的默认值由后端按类型给
 * （门 210/0，窗 120/90），几何的唯一来源仍是墙的端点。
 */
export type OpeningKind = 'door' | 'window'

export type Opening = {
  id: string
  wallId: string
  kind: OpeningKind
  /** 距墙 A 端点的偏移（厘米） */
  offset: number
  width: number
  height: number
  /** 离地高度（厘米）；门为 0 */
  sill: number
}

export type OpeningInput = {
  wallId: string
  kind: OpeningKind
  offset: number
  width: number
  height?: number
  sill?: number
}

export type OpeningPatch = {
  offset?: number
  width?: number
  height?: number
  sill?: number
}

/** 房间用途。与后端的 `room_name.kind` 检查约束一致。 */
export type RoomKind =
  | 'living'
  | 'bedroom'
  | 'kitchen'
  | 'bathroom'
  | 'study'
  | 'hallway'
  | 'balcony'

/** 失配的房间名：墙改过之后哈希对不上任何现存房间，名字悬空在这里。 */
export type StaleRoom = { hash: string; name: string; kind?: RoomKind }

export type Plan = {
  corners: Corner[]
  walls: Wall[]
  rooms: Room[]
  /** 门窗：位置由「墙 + 沿墙偏移」决定，不随物品一起移动 */
  openings: Opening[]
  /** 没参与任何闭合区域的墙数：大于 0 说明还有墙没围上 */
  openWalls: number
  openWallIds: string[]
  /** 失配的房间名：前端据此提示「原来起的名字已失效」并允许清理 */
  staleRooms: StaleRoom[]
  /** 垫在画布下面的底图元数据；没有底图时是 null */
  underlay: Underlay | null
  /** 平面图版本号：撤销/重做写回时带上它做乐观并发 */
  version: number
}

/** 底图元数据。图片字节走 `/api/plan/underlay/image`，不在这份 JSON 里。 */
export type Underlay = {
  contentType: 'image/png' | 'image/jpeg' | 'image/webp'
  widthPx: number
  heightPx: number
  sha256: string
  /** 一个图片像素等于多少世界厘米 */
  cmPerPx: number
  offsetXCm: number
  offsetYCm: number
  rotationDeg: 0 | 90 | 180 | 270
  opacity: number
  visible: boolean
  updatedAt: string
}

/** 底图元数据补丁：只传要改的字段。 */
export type UnderlayPatch = {
  cmPerPx?: number
  offsetXCm?: number
  offsetYCm?: number
  rotationDeg?: 0 | 90 | 180 | 270
  opacity?: number
  visible?: boolean
}

/** 整份替换时的墙：带 id 表示「这面墙原来就在」，撤销删除靠它保住 id。 */
export type WallSnapshot = {
  id?: string
  ax: number
  ay: number
  bx: number
  by: number
  thickness?: number
  arcExtent?: number
}

export type PlanSelection = { wallIds: string[]; itemIds: string[] }
export type SelectionAction = 'move' | 'copy' | 'rotate' | 'delete'
export const transformSelection = (body: PlanSelection & {
  version: number; action: SelectionAction; x: number; y: number; degrees: number
}) => request<PlanSelection>('/api/plan/selection', { method: 'POST', body: JSON.stringify(body) })

export const restoreHistory = (action: 'undo' | 'redo' | 'reset', agentUser?: string) =>
  request<void>('/api/plan/history', {
    method: 'POST',
    headers: agentUser ? { 'X-Agent-Undo': '1', 'X-Agent-User': agentUser } : undefined,
    body: JSON.stringify({ action }),
  })

export const getPlan = () => request<Plan>('/api/plan')

/** 画一面墙；返回保存后的整个户型。 */
export const createWall = async (input: {
  ax: number
  ay: number
  bx: number
  by: number
  thickness?: number
  arcExtent?: number
}): Promise<{ plan: Plan; existing: boolean }> => {
  const { body, res } = await requestWithResponse<Plan>('/api/walls', {
    method: 'POST',
    body: JSON.stringify(input),
  })
  // 幂等创建：同端点、同弧度的墙本来就存在时，服务端不改数据、只带这个头回来。
  return { plan: body, existing: res.headers.get('X-Wall-Existing') === '1' }
}

/** 改一面墙的端点或厚度（拖端点微调长度与角度走这条）。 */
export const updateWall = (
  id: string,
  // PATCH 是部分更新：只传要改的字段，服务端会保留没传的（弧、厚度、端点）。
  input: { ax?: number; ay?: number; bx?: number; by?: number; thickness?: number; arcExtent?: number },
) => request<Plan>(`/api/walls/${id}`, { method: 'PATCH', body: JSON.stringify(input) })

/** 删一面墙。墙上的门窗与挂墙物品会被级联删除。 */
export const deleteWall = (id: string) => request<void>(`/api/walls/${id}`, { method: 'DELETE' })

/** 在墙上开一个门/窗；返回保存后的整个户型。 */
export const createOpening = (input: OpeningInput) =>
  request<Plan>('/api/openings', { method: 'POST', body: JSON.stringify(input) })

/** 改开口的偏移/宽高/离地。 */
export const updateOpening = (id: string, input: OpeningPatch) =>
  request<Plan>(`/api/openings/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  })

/** 删开口（幂等：不存在也算成功）。 */
export const deleteOpening = (id: string) =>
  request<void>(`/api/openings/${encodeURIComponent(id)}`, { method: 'DELETE' })

export type ItemKind = 'furniture' | 'device'
export type ItemStatus = 'normal' | 'idle' | 'maintenance'

/** 家具或设备实例；kind/roomName 由后端 join 出来。 */
export type Item = {
  id: string
  typeKey: string
  kind: ItemKind
  name: string
  roomHash?: string
  roomName?: string
  x: number
  y: number
  rotation: number
  status?: ItemStatus
  attrs?: Record<string, unknown>
  /** 挂墙物品：位置由 (wallId, wallOffset) 决定，x/y/rotation 是服务端算出来的派生值 */
  wallId?: string
  wallOffset?: number
}

export type ItemFilter = {
  room?: string
  kind?: ItemKind
  q?: string
}

export type ItemInput = {
  placement?: { nearId?:string; ontoId?:string; relation?:string; againstWall?:boolean }
  typeKey: string
  name: string
  roomHash?: string
  x: number
  y: number
  rotation?: number
  status?: ItemStatus
  attrs?: Record<string, unknown>
  /** 挂墙物品：给了 wallId 就由服务端按墙重算 x/y/rotation */
  wallId?: string
  wallOffset?: number
}

export type ItemUpdate = {
  name?: string
  roomHash?: string
  x?: number
  y?: number
  rotation?: number
  status?: ItemStatus
  attrs?: Record<string, unknown>
  /** 换一面墙 / 沿墙挪：空字符串表示脱离墙面，回到自由摆放 */
  wallId?: string
  wallOffset?: number
}

/** 物品列表；筛选条件为空时返回全部。 */
export const listItems = (filter: ItemFilter = {}) => {
  const params = new URLSearchParams()
  if (filter.room) params.set('room', filter.room)
  if (filter.kind) params.set('kind', filter.kind)
  if (filter.q) params.set('q', filter.q)
  const query = params.toString()
  return request<Item[]>(`/api/items${query ? `?${query}` : ''}`)
}

/** 新建物品；拖入平面图时使用。 */
export const createItem = (input: ItemInput) =>
  request<Item>('/api/items', { method: 'POST', body: JSON.stringify(input) })

/** 修改物品字段；只传需要改的字段。 */
export const updateItem = (id: string, input: ItemUpdate) =>
  request<Item>(`/api/items/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  })

/** 删除物品。 */
export const deleteItem = (id: string) =>
  request<void>(`/api/items/${encodeURIComponent(id)}`, { method: 'DELETE' })

/** 网络设备的非敏感绑定；token 只存在本地未入库配置，不经过这里。 */
export type DeviceBinding = {
  model: string
  deviceId: string
  ip: string
}

/** 连接探测结果：ok=false 时用 code 区分不可达/鉴权/型号不支持。 */
export type DeviceProbeResult = {
  ok: boolean
  code?: string
  message: string
}

/** HomeKit 的非敏感绑定；设置码/配对密钥不在这里。 */
export type HomekitBinding = {
  accessoryId: string
  name: string
  ip: string
  /** 配对完成标记：由接入向导在配对+测试成功后写入，仅用于前端是否展示控制。 */
  paired?: boolean
}

/**
 * 用待保存（或已保存）的绑定调用插件 Probe。
 * 探测是配置/诊断入口：不写状态、历史或命令日志。
 */
export const probeItem = (id: string, binding: DeviceBinding | HomekitBinding) =>
  request<DeviceProbeResult>(`/api/items/${encodeURIComponent(id)}/probe`, {
    method: 'POST',
    body: JSON.stringify({ binding }),
  })

/**
 * HomeKit 一次性配对：setupCode 只用于本次请求，不落库/不回显。
 * 配对密钥由后端本地 store 保存。
 */
export const pairHomekitItem = (id: string, binding: HomekitBinding, setupCode: string) =>
  request<DeviceProbeResult>(`/api/items/${encodeURIComponent(id)}/homekit/pair`, {
    method: 'POST',
    body: JSON.stringify({ binding, setupCode }),
  })

/** 米家云支持扫码拉取设备列表的区域。 */
export type MijiaCloudRegion = 'cn' | 'sg' | 'us' | 'de' | 'ru'

/** 由服务端根据真实型号识别，设备昵称不能决定安装方式或驱动。 */
export type MijiaDeviceProfile = {
  bindingMode?: 'control' | 'identity'
  category: string
  purpose: string
  mount: Mount | 'unknown'
  tabletop: boolean
  typeKey?: string
  bindable: boolean
  reason?: string
}

/** 米家扫码返回的脱敏设备信息（绝不包含 token）。 */
export type MijiaCloudDevice = {
  profile?: MijiaDeviceProfile
  deviceId: string
  name: string
  model: string
  ip: string
  online: boolean
  isLight: boolean
}

export type MijiaQRSessionStatus = 'pending' | 'ready' | 'expired' | 'failed'

export type MijiaQRSessionSnapshot = {
  sessionId: string
  region: MijiaCloudRegion
  status: MijiaQRSessionStatus
  qrImageDataUrl?: string
  expiresAt: string
  message?: string
  devices?: MijiaCloudDevice[]
}

export type MijiaBindResult = {
  binding: DeviceBinding
  probe: DeviceProbeResult
}

export type MijiaPlacement = {
  sessionId: string
  deviceId: string
  ip?: string
  name: string
  x: number
  y: number
  rotation?: number
  wallId?: string
  wallOffset?: number
  roomHash?: string
}

/** 仅在管理员确认后提交一次，类型由服务端从本次扫码结果确定。 */
export const placeMijiaDevice = (input: MijiaPlacement) =>
  request<{item: Item; binding: Partial<DeviceBinding>; probe: DeviceProbeResult}>('/api/mijia/placements', {
    method: 'POST',
    body: JSON.stringify(input),
  })

/** 发起米家二维码扫码登录会话（仅管理员，会话仅驻留后端内存）。 */
export const createMijiaQRSession = (region: MijiaCloudRegion = 'cn', signal?: AbortSignal) =>
  request<MijiaQRSessionSnapshot>('/api/mijia/qr-sessions', {
    method: 'POST',
    signal,
    body: JSON.stringify({ region }),
  })

/** 轮询米家扫码登录状态与脱敏设备列表（仅会话发起管理员可访问）。 */
export const getMijiaQRSession = (sessionId: string, signal?: AbortSignal) =>
  request<MijiaQRSessionSnapshot>(`/api/mijia/qr-sessions/${encodeURIComponent(sessionId)}`, { signal, cache: 'no-store' })

export const cancelMijiaQRSession = (sessionId: string) =>
  request<void>(`/api/mijia/qr-sessions/${encodeURIComponent(sessionId)}`, {
    method: 'DELETE', signal: AbortSignal.timeout(5000), keepalive: true,
  })

/** 确认绑定扫码选中的单台米家设备：后端合并写入本地 token、保存非敏感绑定并自动探测。 */
export const bindMijiaItem = (
  id: string,
  input: { sessionId: string; deviceId: string; ip?: string },
) =>
  request<MijiaBindResult>(`/api/items/${encodeURIComponent(id)}/mijia/bind`, {
    method: 'POST',
    body: JSON.stringify(input),
  })

/**
 * 整份替换户型（撤销/重做）。
 *
 * 版本号对不上会拿到 409 —— 那是「别处已经改过」，调用方应重新取全量，
 * 而不是把自己的旧快照覆盖上去。
 */
export const replacePlan = (input: { version: number; walls: WallSnapshot[] }) =>
  request<Plan>('/api/plan', {
    method: 'PUT',
    body: JSON.stringify(input),
  })

/** 枚举能力的一个选项：value 入库，label 给人看。 */
export type CapabilityOption = { value: string; label: string }

export type CapabilityType = 'bool' | 'number' | 'enum' | 'string'

/** 类型级能力定义；它没有值，值在 capability_state。 */
export type Capability = {
  key: string
  name: string
  type: CapabilityType
  unit?: string
  min?: number
  max?: number
  step?: number
  options?: CapabilityOption[]
  writable: boolean
  history: boolean
  default?: unknown
}

/** 挂在哪：落地、贴墙、吸顶。挂墙物品必须带 wallId + wallOffset。 */
export type Mount = 'floor' | 'wall' | 'ceiling'

export type ItemType = {
  builtin?: boolean
  key: string
  kind: 'furniture' | 'device'
  name: string
  icons?: string
  mount: Mount
  defaultWidth: number
  defaultDepth: number
  capabilities: Capability[]
  capabilitiesVersion: number
  driver?: string
}

export type ItemTypeInput = {
  key: string
  kind: 'furniture' | 'device'
  name: string
  icons?: string
  mount?: Mount
  defaultWidth?: number
  defaultDepth?: number
  capabilities: Capability[]
  driver?: string
}

export type ItemTypeUpdate = {
  name?: string
  icons?: string
  mount?: Mount
  defaultWidth?: number
  defaultDepth?: number
  capabilities?: Capability[]
  /** 乐观锁：修改 capabilities 时必填（否则 400），过期返回 409 */
  capabilitiesVersion?: number
  /** 省略表示不变；空字符串表示清除 */
  driver?: string
}

/** 全部类型模板。成员也能读。 */
export const listItemTypes = () => request<ItemType[]>('/api/item-types')

/** T8：设备能力命令请求。requestId 用 UUID 作幂等键。 */
export type CommandInput = {
  departureRoomHash?: string
  expectedUpdatedAt?: string
  capabilityKey: string
  value: unknown
  requestId: string
}

export type CommandResult = {
  observation?: CapabilityState
  verified?: 'simulator' | 'device' | 'demo'
  requestId: string
  status: 'ok'
  value: unknown
}

export type CommandLog = {
  id: number
  requestId: string
  itemId?: string
  capabilityKey?: string
  target?: unknown
  status: 'ok' | 'failed' | 'timeout' | 'rejected'
  error?: string
  source: 'manual' | 'automation' | 'device' | 'timeout'
  createdAt: string
  completedAt?: string
  durationMs?: number
}

export const sendItemCommand = (itemId: string, input: CommandInput, confirmed = false, editor?: SessionUser) =>
  request<CommandResult>(`/api/items/${encodeURIComponent(itemId)}/commands`, {
    method: 'POST',
    headers: confirmed ? {
      'X-Confirm-Device': itemId,
      ...(editor ? {
        'X-Agent-Editor': '1', 'X-Agent-User': editor.id,
        'X-Agent-Home': editor.householdId ?? '', 'X-Agent-Access': editor.accessRevision ?? '',
      } : {}),
    } : undefined,
    body: JSON.stringify(input),
  })

export type SafetyStatus = {
  manualOverrides?: { capabilityKey: string; until: string }[]
  inProgress?: boolean
  lastPollAt?: string
  deviceTemperatureAt?: string
  holds: { capabilityKey: string; until: string; mine: boolean }[]
  lastAttemptAt?: string
  lastReadAt?: string
  lastChangedAt?: string
  lastConfirmedAt?: string
  lastResult?: 'ok' | 'failed' | 'rejected' | 'timeout'
  lastSource?: 'manual' | 'automation' | 'device'
  lastError?: string
  deviceTemperature?: number
  overheated?: boolean
  simulatedOccupied?: boolean
  simulatedUntil?: string
}

export const readSafety = (id: string) => request<SafetyStatus>(`/api/items/${encodeURIComponent(id)}/safety`)
export const updateSafety = (id: string, input: { capabilityKey: string; minutes: number; simulatedOccupied?: boolean }) =>
  request<SafetyStatus>(`/api/items/${encodeURIComponent(id)}/safety`, {
    method: 'PUT', body: JSON.stringify(input),
  })

export const listCommandLogs = (limit = 50) =>
  request<CommandLog[]>(`/api/command-logs?limit=${encodeURIComponent(limit)}`)

export type CapabilityState = {
  itemId: string
  capabilityKey: string
  value: unknown
  source: 'manual' | 'automation' | 'device' | 'timeout'
  updatedAt: string
}

export const listItemStates = (itemId: string) =>
  request<CapabilityState[]>(`/api/items/${encodeURIComponent(itemId)}/states`)

export type StateHistory = {
  id: number
  itemId: string
  capabilityKey: string
  value: unknown
  source: 'manual' | 'automation' | 'device' | 'timeout'
  recordedAt: string
}

export const listItemHistory = (
  itemId: string,
  opts?: { key?: string; from?: string; to?: string; limit?: number },
) => {
  const qs = new URLSearchParams()
  if (opts?.key) qs.set('key', opts.key)
  if (opts?.from) qs.set('from', opts.from)
  if (opts?.to) qs.set('to', opts.to)
  if (opts?.limit) qs.set('limit', String(opts.limit))
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  return request<StateHistory[]>(`/api/items/${encodeURIComponent(itemId)}/history${suffix}`)
}

export type ImportRowError = { row: number; message: string }
export type ImportReport = {
  created: number
  updated: number
  skipped: number
  autoAssignedRooms?: number
  wallMounted?: number
  warnings?: ImportRowError[]
  errors: ImportRowError[]
}

export const exportItemsUrl = (format: 'json' | 'csv') =>
  `/api/items/export?format=${encodeURIComponent(format)}`

export const importItems = (input: {
  format: 'json' | 'csv'
  mode: 'skip' | 'overwrite'
  content: string
}) =>
  request<ImportReport>('/api/items/import', {
    method: 'POST',
    body: JSON.stringify(input),
  })

export type SimConfig = {
  delayMs: number
  failureRate: number
}

export const getSimConfig = () => request<SimConfig>('/api/sim/config')

export const updateSimConfig = (input: SimConfig) =>
  request<SimConfig>('/api/sim/config', {
    method: 'PUT',
    body: JSON.stringify(input),
  })

export type WallScreenSnapshot = {
  plan: Plan
  items: Item[]
  types: ItemType[]
  states: CapabilityState[]
  simEnv?: SimEnv
  serverTime: string
}

export const getWallSnapshot = (signal?: AbortSignal) => request<WallScreenSnapshot>('/api/wall/snapshot', { signal })

export type SimTickResult = { minutes: number; simulatedAt: string }

export const advanceSimulation = (minutes: number) =>
  request<SimTickResult>('/api/sim/tick', {
    method: 'POST',
    body: JSON.stringify({ minutes }),
  })

/** 新建类型（仅管理员）。 */
export const createItemType = (input: ItemTypeInput) =>
  request<ItemType>('/api/item-types', { method: 'POST', body: JSON.stringify(input) })

/** 修改类型（仅管理员）。key 不可改。 */
export const updateItemType = (key: string, input: ItemTypeUpdate) =>
  request<ItemType>(`/api/item-types/${encodeURIComponent(key)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  })

/** 删除类型（仅管理员）；仍被物品引用时返回 409。 */
export const deleteItemType = (key: string) =>
  request<void>(`/api/item-types/${encodeURIComponent(key)}`, { method: 'DELETE' })

/** 给房间起名或改用途。哈希必须是当前户型里存在的房间。 */
export const updateRoomName = (hash: string, input: { name: string; kind?: RoomKind }) =>
  request<Plan>(`/api/rooms/${encodeURIComponent(hash)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  })

/** 清掉房间名。幂等：失配的旧名字也用它清理。 */
export const clearRoomName = (hash: string) =>
  request<void>(`/api/rooms/${encodeURIComponent(hash)}`, { method: 'DELETE' })

/** 底图的图片地址。带上 sha 做缓存键：换图就换 URL，旧缓存自然失效。 */
export const underlayImageUrl = (sha: string) => `/api/plan/underlay/image?sha=${encodeURIComponent(sha)}`

/** 上传原始图片字节，覆盖默认的 JSON 请求类型。 */
export async function uploadUnderlay(file: File): Promise<Plan> {
  return request<Plan>('/api/plan/underlay', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: file,
  })
}

/** 改底图的定标与显示参数（仅管理员）。 */
export const updateUnderlay = (patch: UnderlayPatch) =>
  request<Plan>('/api/plan/underlay', { method: 'PATCH', body: JSON.stringify(patch) })

/** 删掉底图（仅管理员）；幂等。 */
export const clearUnderlay = () => request<void>('/api/plan/underlay', { method: 'DELETE' })

/** 场景条件与步骤树类型，与 openapi.yaml 对齐。 */
export type ModeCondition = {
  itemId: string
  capability: string
  op: '==' | '!=' | '>' | '>=' | '<' | '<='
  value: unknown
}

export type ModeGuard = {
  all?: ModeCondition[]
  any?: ModeCondition[]
}

export type ModeNode = {
  nodeId: string
  type: 'action' | 'delay' | 'choose'
  alias?: string
  enabled?: boolean
  continueOnError?: boolean
  itemId?: string
  capability?: string
  value?: unknown
  valueFrom?: 'comfort'
  ms?: number
  when?: ModeGuard
  then?: ModeNode[]
  else?: ModeNode[]
}

export type ModeDefinition = {
  version: number
  guard?: ModeGuard
  defaults?: { continueOnError?: boolean }
  steps: ModeNode[]
}

export type Mode = {
  id: string
  name: string
  definition: ModeDefinition
  runMode: 'single' | 'restart' | 'queued' | 'parallel'
  enabled: boolean
  createdBy?: string
  createdAt: string
  updatedAt: string
}

export type RunStepStatus = 'pending' | 'running' | 'ok' | 'failed' | 'skipped'

export type RunStep = {
  runId: string
  nodeId: string
  path: string
  alias?: string
  status: RunStepStatus
  error?: string
  note?: string
  startedAt?: string
  finishedAt?: string
}

export type RunStatus = 'running' | 'ok' | 'failed' | 'cancelled'

export type Run = {
  id: string
  modeId?: string
  status: RunStatus
  source: 'manual' | 'automation' | 'device' | 'timeout'
  startedAt: string
  finishedAt?: string
  reason?: string
  steps: RunStep[]
}

export type ModeInput = {
  name: string
  definition: ModeDefinition
  runMode?: 'single' | 'restart' | 'queued' | 'parallel'
  enabled?: boolean
}

/** 列出所有场景模式。 */
export const listModes = () => request<Mode[]>('/api/modes')

/** 获取单个场景模式详情。 */
export const getMode = (id: string) => request<Mode>(`/api/modes/${encodeURIComponent(id)}`)

/** 新建场景模式（仅管理员）。 */
export const createMode = (input: ModeInput) =>
  request<Mode>('/api/modes', {
    method: 'POST',
    body: JSON.stringify(input),
  })

/** 更新场景模式（仅管理员）。 */
export const updateMode = (id: string, input: ModeInput) =>
  request<Mode>(`/api/modes/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify(input),
  })

/** 删除场景模式（仅管理员）。 */
export const deleteMode = (id: string) =>
  request<void>(`/api/modes/${encodeURIComponent(id)}`, { method: 'DELETE' })

/** 触发执行场景模式，返回 202 与初始 Run。 */
export const runMode = (id: string, requestId: string, confirmHousehold = false, expectedUpdatedAt?: string) =>
  request<Run>(`/api/modes/${encodeURIComponent(id)}/run`, {
    method: 'POST',
    body: JSON.stringify({ requestId, expectedUpdatedAt, ...(confirmHousehold && { confirmHousehold: true }) }),
  })

/** 查询一次执行的最新状态与步骤时间线（用于刷新/重连恢复）。 */
export const getRun = (id: string) => request<Run>(`/api/runs/${encodeURIComponent(id)}`)

/** 取消正在运行的场景执行。 */
export const cancelRun = (id: string) =>
  request<Run>(`/api/runs/${encodeURIComponent(id)}/cancel`, { method: 'POST' })

export type SimSeason = 'auto' | 'spring' | 'summer' | 'autumn' | 'winter'
export type EffectiveSeason = 'spring' | 'summer' | 'autumn' | 'winter'

export type SimEnv = {
  season: SimSeason
  effectiveSeason: EffectiveSeason
  outdoorTemp?: number
  outdoorHumidity?: number
}

export type SimEnvInput = {
  season: SimSeason
  outdoorTemp?: number
  outdoorHumidity?: number
}

/** 读取当前仿真季节与室外环境。 */
export const getSimEnv = () => request<SimEnv>('/api/sim/env')

/** 更新仿真季节与室外环境（仅管理员）。 */
export const updateSimEnv = (input: SimEnvInput) =>
  request<SimEnv>('/api/sim/env', {
    method: 'PUT',
    body: JSON.stringify(input),
  })

/** E3/E4 智能管家情绪标签（对齐本地 sakura/character.json 6 情绪）。 */
export type ButlerEmotion = '中性' | '不满' | '害羞' | '请求' | '困惑' | '惊讶'

export type ButlerProbeResult = {
  ok: boolean
  configured: boolean
  milliseconds: number
  statusCode?: number
  model: string
  detail: string
}

export type ButlerParsedIntent = {
  room: string
  device: string
  action: string
  params?: Record<string, unknown>
  emotion?: ButlerEmotion
  reply?: string
  batch?: boolean
}

export type ButlerPlannedAction = {
  min?: number
  max?: number
  step?: number
  unit?: string
  itemId: string
  itemName: string
  roomName?: string
  capabilityKey: string
  capabilityName: string
  value: unknown
  displayValue: string
}

export type ButlerClarifyOption = {
  itemId: string
  itemName: string
  roomName?: string
}

export type ButlerParseResult = {
  controlBlocked?: boolean
  subject?: number
  edit?: import('../features/agent/editorActions.ts').CanvasEdit
  confirmationToken?: string
  status: 'confirm' | 'clarify' | 'rejected' | 'unparseable' | 'answer'
  source: ModelProvider | 'keyword-fallback'
  intent: ButlerParsedIntent
  actions: ButlerPlannedAction[]
  clarifyOptions?: ButlerClarifyOption[]
  highRisk: boolean
  highRiskReason?: string
  emotion: ButlerEmotion
  reply: string
  examples?: string[]
  dangerousOperation?: { token: string; target: string; count: number }
}

export type ButlerExecuteItemResult = {
  itemId: string
  capabilityKey: string
  status: 'ok' | 'rejected'
  value?: unknown
  error?: string
}

export type ButlerExecuteResult = {
  status: 'ok' | 'partial' | 'rejected'
  emotion: ButlerEmotion
  reply: string
  results: ButlerExecuteItemResult[]
}

export type ButlerHabitSuggestion = {
  key: string
  itemId: string
  itemName: string
  roomName?: string
  capabilityKey: string
  capabilityName: string
  value: unknown
  displayValue: string
  timeSlot: string
  count: number
  lastSeen: string
  title: string
  explanation: string
}

export type ButlerHabitReport = {
  totalOkLogs: number
  minRequired: number
  insufficientData: boolean
  message: string
  suggestions: ButlerHabitSuggestion[]
}

export type ModelProvider = 'deepseek' | 'openai' | 'gemini' | 'custom'
export const providerLabels = { deepseek:'DeepSeek', openai:'OpenAI', gemini:'Gemini', custom:'部署者配置的接口' }
export type ButlerModelStatus = {
  chatScope?: string
  contextTokens?: number
  historyBytes?: number
  keyRevision?: string
  providers?: ButlerModelStatus[]
  model: string
  provider: ModelProvider
  vision: boolean
  visionModels?: string[]
  configured: boolean
  personal: boolean
}
// A stored provider key can serve both image and text-only model versions.
// Older servers describe the selected version only. Never assume the rest.
export function selectModelVersion(option: ButlerModelStatus, model: string): ButlerModelStatus {
  const vision = option.visionModels?.includes(model) ?? (option.model === model && option.vision)
  return { ...option, model, vision }
}
const modelPath = '/api/butler/model'
const modelHeaders = (account?:string) => account ? { 'X-Model-User':account } : undefined
export const getButlerModel = (account?:string, signal?: AbortSignal) => request<ButlerModelStatus>(modelPath,{headers:modelHeaders(account),signal})
export const saveButlerModel = (model: string, apiKey?: string, account?:string) =>
  request<ButlerModelStatus>(modelPath, { method: 'PUT', headers:modelHeaders(account), body: JSON.stringify({ model, apiKey }) })
export const clearButlerModel = (account:string|undefined, provider:ModelProvider) => request<ButlerModelStatus>(modelPath+'?provider='+encodeURIComponent(provider), { method: 'DELETE',headers:modelHeaders(account) })

/** 非破坏性测试外部 LLM（DeepSeek / OpenAI 兼容）连通性。 */
export const probeButler = (account:string|undefined, target:ButlerModelStatus) =>
  request<ButlerProbeResult>('/api/butler/probe?'+new URLSearchParams({provider:target.provider, model:target.model, personal:String(target.personal)}), {
    headers:{...modelHeaders(account), ...(target.keyRevision ? {'X-Model-Revision': target.keyRevision} : {})},
    method: 'POST',
    body: JSON.stringify({}),
  })

/** 解析自然语言指令（外部 LLM 或本地关键词降级 + 本地白名单/指代/歧义/高危校验）。 */
export const parseButler = (input: {
  utterance: string
  conversationId: string
  allowExternalLLM?: boolean
  expectedModel?: string
  expectedProvider?: string
  expectedKeyRevision?: string
  expectedPersonal?: boolean
  direct?: boolean
  fullEditor?: boolean
  canvasImage?: string
  canvasImageConsent?: boolean
  focusItem?: number
  placementContext?: import('../features/agent/workMemory.ts').PlacementContext
  toolFeedback?: string
  canvas?: import('../features/agent/editorContext.ts').EditorContext
  shareDevices?: boolean
  history?: Array<{user:string; assistant:string}>
  forceFallback?: boolean
  clarifyItemId?: string
}, account?: string, signal?: AbortSignal) =>
  request<ButlerParseResult>('/api/butler/parse', {
    headers:modelHeaders(account),
    signal,
    method: 'POST',
    body: JSON.stringify(input),
  })

/** 下发用户确认后的智能管家指令（经统一控制层 CommandHandler 执行）。 */
export const executeButler = (input: {
  confirmationToken?: string
  actions: Array<{ itemId: string; capabilityKey: string; value: unknown }>
  conversationId?: string
  confirmedHighRisk?: boolean
  deleteToken?: string
}) =>
  request<ButlerExecuteResult>('/api/butler/execute', {
    method: 'POST',
    body: JSON.stringify(input),
  })

/** 获取基于真实操作日志挖掘的可解释习惯建议。 */
export const listButlerSuggestions = () => request<ButlerHabitReport>('/api/butler/suggestions')

/** 持久化忽略某条习惯建议。 */
export const dismissButlerSuggestion = (key: string) =>
  request<void>('/api/butler/suggestions/dismiss', {
    method: 'POST',
    body: JSON.stringify({ key }),
  })
