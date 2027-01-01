import type { InferenceInput, Proposal } from './inference.ts'
import { request, type SessionUser } from '../../api/client.ts'
import type { DraftWall } from './trace.ts'
import { useLiveStore } from '../../store/liveState.ts'

export type AgentUser = SessionUser
export type SkillEntry = {name:string; title:string; description:string; example:string; tools:string[]}
export type HomeCheck = {revision:number; checked:number; unknown:number; on:number; manual:number; text:string}
export function isHomeCheck(text: string) {
  return /^(?:请|帮我|麻烦)?(?:做(?:个|一次)?)?(?:离家(?:前)?检查|睡前检查|全屋检查|检查(?:一下)?全屋(?:设备|安全|状态)?|\/check|\$home-check)(?:一下)?[。!！]?$/i.test(text.trim().replace(/\s/g, ''))
}
export type RoutineAction={itemId:string; minute:number;on:boolean}
export type RoutineDraft={title:string;repeat:'once'|'daily'|'weekdays'|'weekends';date?:string;actions:RoutineAction[]}
export type RoutineBlock = {
  code: 'manual_yield' | 'manual_protected' | 'protected' | 'reading' | 'authorization' | 'unverified' | 'unavailable' | 'conflict' | 'unknown'
  until?: string
  retryBefore?: string
}
export type RetryRef = { id: string; date: string; step: number }
export type Routine=RoutineDraft & {id:string;physical?:boolean;zone:string;start:string;paused:boolean;targets:{name:string;type:string;room:string}[];lastDate?:string;lastSlot:number;completed:number;status?:'running'|'ok'|'missed'|'blocked';block?:RoutineBlock;recovered?:number[]}
export type RoutinePreview={token:string;expires:string;routine:Routine}
export type DotNotice={itemId:string;kind:'habit'|'safety';text:string;on?:boolean}
export type Tools = {schedule?:boolean} & Record<'enabled' | 'inventory' | 'memory' | 'learn' | 'reminders' | 'lights' | 'trace' | 'import' | 'dot' | 'control' | 'physical', boolean>
export type Entry = { id: string; text: string; minute: number | null; date?: string; completed?: string; due?: boolean }
export type JournalChange = {op:'add'; text:string; minute:number|null; date?:string} | {op:'done'|'remove'; id:string}
export type Memo = { note: string; minute: number | null; target: boolean | null; muted: boolean }
export type Habit = { minute: number; days: number; last: string; text: string; target: boolean | null }
export type AgentItem = {
  schedulable?:boolean
  id: string; name: string; kind: 'device' | 'furniture'; typeName: string; typeKey: string
  room: string; roomHash: string; x: number; y: number; status: string; on: boolean | null; updated: string | null
  lamp: boolean; memo: Memo; habit?: Habit; due: boolean; done: boolean
}
export type Dashboard = {
  routines?:Routine[]; publishedRoutineId?:string; notices?:DotNotice[]
  entries?: Entry[]
  revision: number; tools: Tools; zone: string; now: string; learningSince?: string; items: AgentItem[]
}
export type Tick = { poll: boolean; revision: number; due: number; scheduled?: boolean }
export type Reading = { key: string; value: boolean | number; at: string; source: string }
export type Insights = {
  windowStart: string; windowEnd: string; samples: number; missingBaseline: boolean
  invalidSamples: number; historyLimited: boolean
  readings: Reading[]; recent: Reading[]; partial: boolean; starts: number; stops: number
  reportedStarts: number; reportedStops: number
  commandsOn: number; commandsOff: number; commandsPartial: boolean
}
type Ticket = { token: string; expires: string }
export type LightPreview = Ticket & { item: AgentItem }
export type AgentRoomKind = 'living' | 'bedroom' | 'study' | 'kitchen' | 'bathroom' | 'balcony' | 'hallway'
export type AgentRoomDraft = { hash: string; name: string; kind: AgentRoomKind }
export type InferredRoom = AgentRoomDraft & {
  areaM2: number
  centerX: number
  centerY: number
  doors: number
  windows: number
  exteriorDoors: number
  exteriorWindows: number
  reason: string
}
export type AgentItemDraft = {
  name: string
  typeKey: string
  roomHash?: string
  x: number
  y: number
  rotation: number
}
export type SuggestedItem = AgentItemDraft & {
  roomName: string
  wallMounted: boolean
  matchedOpening: boolean
}
export type SpatialRelation='beside'|'center'|'left'|'right'|'above'|'below'|'topLeft'|'topRight'|'bottomLeft'|'bottomRight'
export type MoveRequest={itemId:string;dx:number;dy:number;ontoId?:string;nearId?:string;roomHash?:string;relation?:SpatialRelation;againstWall?:boolean;onFloor?:boolean}
export type FurnitureMove={id:string;name:string;typeKey:string;fromX:number;fromY:number;x:number;y:number;rotation:number;roomName?:string;roomHash?:string}
export type MovePreview=(Ticket & {moves:FurnitureMove[]}) | {unchanged:string}
export type RoomSpec = {
  widthCm?:number; depthCm?:number; areaM2?:number; name:string; kind:string
  furniture:Array<{name:string;typeKey:string;x?:number;y?:number;on?:string}>
}
export type PlanPreview = Ticket & {
  draft?:Draft
  previewOnly?:boolean
  rooms: number
  segments: number
  doors: number
  windows: number
  area: number
  outlines: Record<string,[number,number][]>
  layout: { names: RoomHint[] | null; objects: PlacedItem[] | null }
  inferredRooms?: InferredRoom[]
  suggestedItems?: SuggestedItem[]
  roomNameCount?: number
  itemCount?: number
  wallMountedCount?: number
  roomAssignedCount?: number
  conflicts?: string[]
}
export function checkedReceipt(
  result: import('../../api/client').CommandResult,
  id: string,
  wanted: unknown,
  itemId: string,
  key: string,
) {
  if (result?.requestId !== id || result.status !== 'ok' || result.value !== wanted ||
    (result.verified !== 'device' && result.verified !== 'simulator'))
    throw Error('操作结果待核实。请先查看当前设备状态，勿重复下发。')
  const observation = result.observation
  if (observation) {
    if (observation.itemId !== itemId || observation.capabilityKey !== key || observation.value !== wanted ||
        !['manual', 'automation', 'device'].includes(observation.source) ||
        !Number.isFinite(Date.parse(observation.updatedAt)) ||
        (result.verified === 'device' && observation.source !== 'device'))
      throw Error('回执与设备状态不一致。请先查看当前设备状态，勿重复下发。')
    // Immediately reflect the verified observation. The live store keeps a
    // newer websocket reading if a second command already superseded ours.
    useLiveStore.getState().reconcileItemStates(itemId, [observation])
  }
  return result.verified === 'device' ? '设备回读一致' : '仿真状态已核对'
}
export type DeviceSetting = { on: boolean; capability?: never; value?: never } | { capability: string; value: number | string; on?: null }
export type SwitchPreview = LightPreview & DeviceSetting & {
  retry?: RetryRef
  validForMs?:number
  physical: boolean; name: string; before: boolean | string | number | null; unit?: string;
  options?: {label:string;value:string}[] | null
}
export function settingFields(setting:DeviceSetting): DeviceSetting {
  return typeof setting.on === 'boolean' ? {on:setting.on} : {capability:setting.capability, value:setting.value}
}
export function describeSetting(p: SwitchPreview) {
  const show = (v: SwitchPreview['before']) => v == null ? '状态未知' : typeof v === 'boolean' ? onText(v) : (p.options?.find(o => o.value === v)?.label ?? String(v)) + (p.unit || '')
  return [p.name, show(p.before), '→', show(p.on ?? p.value ?? null)].filter(Boolean).join(' ')
}
export type ImportItem = {name:string; typeKey:string; x:number; y:number; rotation:number; roomName?:string; roomHash?:string}
export type RoomHint = {hash:string; name:string; kind:string}
export type PlacedItem = ImportItem & {wall?: number; fixed:boolean; reason?:string}
export type Draft = { previewOnly?:boolean; version: number; walls: DraftWall[]; automatic?:boolean; append?:boolean; items?:ImportItem[]; rooms?:RoomHint[] }
export const dueCount = (d:Dashboard) => (d.notices?.length ?? 0) + d.items.filter(i=>i.due).length + (d.entries?.filter(e=>e.due).length ?? 0)


export function agentClient({ id: userID, householdId, accessRevision }: AgentUser, editor = false) {
  function call<T>(path: string, method = 'GET', revision?: number, body?: unknown, signal?:AbortSignal) {
    return request<T>('/api/agent' + path, {
      method, signal, cache: 'no-store',
      headers: {
        'X-Agent-User': userID, 'X-Agent-Home': householdId ?? '',
        'X-Agent-Access': accessRevision ?? '',
        ...(editor && ['/plan','/plan/preview','/infer'].includes(path) ? {'X-Agent-Editor':'1'} : {}),
        ...(revision != null ? { 'X-Agent-Revision': String(revision) } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  }
  return {
    infer: (rev:number, input:InferenceInput, signal:AbortSignal) => call<Proposal>('/infer','POST',rev,input,signal),
    dashboard: (signal?: AbortSignal) => call<Dashboard>('', 'GET', undefined, undefined, signal),
    skills: (signal: AbortSignal) => call<{agent: SkillEntry[]; dot: SkillEntry[]; revision:number}>('/skills','GET',undefined,undefined,signal),
    checkup: (signal: AbortSignal) => call<HomeCheck>('/checkup','GET',undefined,undefined,signal),
    tick: () => call<Tick>('/tick'),
    routines: (signal: AbortSignal) => call<Pick<Dashboard, 'revision' | 'routines'>>('/dot/routines', 'GET', undefined, undefined, signal),
    planRoutine:(rev:number,draft:RoutineDraft,id?:string)=>call<RoutinePreview>('/dot/routines','POST',rev,{op:'preview',draft,id}),
    publishRoutine:(rev:number,draft:RoutineDraft,token:string,id?:string,confirmPhysical=false)=>call<Dashboard>('/dot/routines','POST',rev,{op:'publish',draft,token,id,confirmPhysical}),
    manageRoutine:(rev:number,op:'pause'|'remove',id:string)=>call<Dashboard>('/dot/routines','POST',rev,{op,id}),
    journal: (rev:number, change:JournalChange) => call<Dashboard>('/dot','POST',rev,change),
    propose: (rev:number, itemId:string, setting:DeviceSetting, retry?:RetryRef) => call<SwitchPreview>('/dot/switch','POST',rev,{itemId,...settingFields(setting),retry}),
    switch: (rev:number, p:SwitchPreview) => call<import('../../api/client').CommandResult>('/dot/switch','POST',rev,{itemId:p.item.id,...settingFields(p),token:p.token,retry:p.retry}),
    insights: (id: string) => call<Insights>('/insights/' + encodeURIComponent(id)),
    tools: (rev: number, tools: Tools) => call<Dashboard>('/tools', 'PUT', rev, tools),
    forget: (rev: number) => call<Dashboard>('', 'DELETE', rev),
    save: (rev: number, id: string, memo: Memo) => call<Dashboard>('/memory/' + encodeURIComponent(id), 'PUT', rev, memo),
    respond: (rev: number, id: string, choice: 'done' | 'snooze') =>
      call<Dashboard>('/memory/' + encodeURIComponent(id) + '/respond', 'POST', rev, { choice }),
    preview: (rev: number, itemId: string) => call<LightPreview>('/preview', 'POST', rev, { itemId }),
    cancel: (rev: number, token: string) => call<{ cancelled: true }>('/preview', 'DELETE', rev, { token }),
    confirm: (rev: number, itemId: string, token: string) =>
      call<{ status: string }>('/confirm', 'POST', rev, { itemId, token }),
    previewMove:(rev:number,version:number,move:MoveRequest)=>call<MovePreview>('/plan/preview','POST',rev,{version,move}),
    applyMove:(rev:number,version:number,move:MoveRequest,token:string)=>call<{moved:number}>('/plan','POST',rev,{version,move,token}),
    previewPlan: (rev: number, draft: Draft & {room?: RoomSpec}) => call<PlanPreview>('/plan/preview', 'POST', rev, draft),
    applyPlan: (rev: number, draft: Draft, token: string) =>
      call<{ version: number }>('/plan', 'POST', rev, { ...draft, token }),
  }
}

export type AgentClient = ReturnType<typeof agentClient>
export const errorText = (e: unknown) => e instanceof Error ? e.message : '请求未完成，请重试。'
export const minuteText = (minute: number | null) => minute === null ? '' :
  [Math.floor(minute / 60), minute % 60].map(v => String(v).padStart(2, '0')).join(':')
export const onText = (on: boolean | null) => on === null ? '状态未知' : on ? '开启' : '关闭'
export const itemName = (i: AgentItem) => (i.room || (i.roomHash ? '未命名房间' : '未分配房间')) + ' · ' + (i.name || i.typeName)
export const itemPosition = (i: AgentItem) =>
  '户型坐标（厘米） · X ' + +i.x.toFixed(2) + '，Y ' + +i.y.toFixed(2) + ' · 编号 ' + i.id.slice(0, 8)
export function timeText(timestamp: string, timeZone: string) {
  return new Date(timestamp).toLocaleString('zh-CN', {
    timeZone, hourCycle: 'h23', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
  })
}
export const field = 'min-w-0 rounded-md border border-border-default bg-bg-app px-2.5 py-2 text-sm text-text-primary outline-none focus:border-accent'
