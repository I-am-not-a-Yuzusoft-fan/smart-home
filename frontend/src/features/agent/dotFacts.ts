import { minuteText, onText, type AgentItem, type Dashboard, type Reading, type Routine } from './client'
import { readText } from './AgentMemory'
import { homeTime } from './intent'
import { personalRequest } from './dotDialogue'
import { routineTargetName } from './routines'
import { blockedSummary } from './routineOutcome'

type Tool = { tool: 'task_result' | 'follow_result'; itemId?: string }
const fields = {
  亮度: 'brightness',
  色温: 'color_temp',
  音量: 'volume',
  开合度: 'position',
  开度: 'position',
  目标温度: 'target_temp',
  设备温度: 'device_temperature',
  温度: 'temperature',
  湿度: 'humidity',
  照度: 'illuminance',
  功率: 'power_w',
} as const
type Field = keyof typeof fields
type Request = { prompt: string; itemId?: string; diagnose?: boolean; direction?: boolean } & (
  | { kind: 'clock' | 'state' | 'follow' | 'result' | 'stop' | 'tracking' }
  | { kind: 'measurement'; field: Field; target?: DeviceFocus; implicit: boolean }
)
export type FollowTarget = {
  id: string
  date: string
  step?: number
  signature: string
}
export type DeviceFocus = Pick<AgentItem, 'id' | 'room' | 'roomHash' | 'name' | 'typeKey'>
type Answer = { text: string; focus?: DeviceFocus; follow?: FollowTarget; finished?: FollowTarget; context?: string }

const compact = (text: string) => text.normalize('NFKC').replace(/[\s，,。！!?？、·]/g, '')
const report = /提醒|通知|告诉我|跟我说|跟进|告知|说一声|报个信|回我|反馈|发个消息/
const event = /关|开|熄|灭|亮|执行|完成|结束|办好|跑完|生效|成功|结果|回执/
const status =
  /(?:关(?:闭|掉|上)?|开(?:启|好)?|熄灭?|亮|灭|执行|完成|结束|办好|跑完|生效|成功|失败|到点|做完)(?:[好完掉上了着过成]|成功)*(?:没|吗|嘛|呢|么)/
const lookup =
  /(?:任务|流程|定时|步骤).*(?:进度|情况|结果|回执|怎么样|状态|到哪)|(?:查看|查一下|查查|查询|看看|看下|确认|核对|现在|当前).*(?:开着|关着|状态|结果|回执|是开是关)|(?:开没开|关没关|开了没|关了没|是开是关|是不是还?开着|有没有关|有没有开|有没有执行|到底关没|还没关|怎么没关)/
const meta =
  /为什么|怎么回事|什么意思|参数(?:有误|无效|错误)|刚才.*(?:报错|出错)|你说的|你说过|假如|如果|比如|举例|要是|能不能解释|解释一下/
const cancel = /(?:不(?:要|用|必|需|想|再)|别|取消|停止|先不|无需).*(?:跟进|通知|提醒|告诉我|跟我说)/
const confirmation = /^(?:嗯|对(?:的|啊)?|是的|没错|就是|是这个|好的|确认)(?:就是|我说的是|是|查|那个|这)?/
const greeting = /^(?:嗨|你好|您好|哈[喽啰]|在吗|早上好|晚上好|早安|晚安|谢谢|辛苦了|hi|hello)(?:啊|呀|哦|啦|dot)*$/i
const task = /任务|流程|计划|定时|步骤|执行|结果|完成|回执|成功|失败|生效|\d{1,2}:\d{2}/

// A negative observation is evidence of what the user wants investigated,
// never a request to repeat a command. Leave hypothetical advice to chat.
function asksWhy(s: string) {
  if (/假如|如果|举例|假设|比如|要是|怎么办才|如何避免|怎么避免|原理|以后|如何设置|怎么设置|提醒我|记住/.test(s))
    return false
  const negative =
    /(?:没(?:有|能|被)?|未(?:能|按时)?|不曾)(?:按时|如期|自动|成功|正常|被|给我|把|将|让|帮我|准时)*(?:打?开|关|亮|熄|灭|执行|完成|生效|启动|运行|动作|反应)|失败|受阻|被拒绝|被拦截|让位了/
  return (
    negative.test(s) &&
    (/为什么|为何|为啥|怎么|咋|原因|出错|哪里|哪儿|什么情况|刚才|刚刚/.test(s) ||
      task.test(s) ||
      /没(?:有|能)?(?:打?开|关|亮|熄|灭)/.test(s))
  )
}

// A present-tense reading and a scheduled action can disagree (e.g. someone
// switched the lamp back on). An explicit state question needs no task step.
function asksForState(s: string) {
  if (task.test(s) || /亮度|温度|湿度|电量|历史|记录|几次|多少次/.test(s)) return false
  return (
    /(?:开|关|亮|灭)着(?:的)?(?:吗|么|没|呢|嘛|啊|呀)?$|开着?还?是关|关着?还?是开|亮不亮|还亮吗/.test(s) ||
    /状态(?:是什么|如何|怎么样)?(?:呢|吗|呀|啊|吧)?$/.test(s) ||
    (/现在|当前|这会儿|目前|此刻/.test(s) && (status.test(s) || lookup.test(s)))
  )
}

function explicitFollow(s: string) {
  if (
    meta.test(s) ||
    status.test(s) ||
    cancel.test(s) ||
    /(?:先|现在|立即|马上|帮我把|给我把).*(?:开|关)|别关|不关|没关|没有关/.test(s)
  )
    return false
  if (/(?:你会|会不会|是否会|会自动|能否自动).*(?:提醒|通知|跟进|告诉|告知)/.test(s)) return false
  const index = s.search(report)
  if (index < 0 || /(?:提醒|通知|告诉|跟进)(?:我)?(?:了|过|没)|提醒我(?:去|记得|再|把|开|关)/.test(s)) return false
  // “提醒我关灯”是另一项操作。用户请求的是已有动作完成时的回音，才可以临时跟进。
  const before = s.slice(0, index)
  return (
    (event.test(before) && /之后|以后|后|时|了|完|好|成功|结束|完成|结果|回执/.test(before)) ||
    /(?:跟进|通知我|提醒我).*(?:执行结果|任务结果|回执)/.test(s)
  )
}

function asksAboutTracking(s: string) {
  if (!s.includes('跟进')) return false
  const question = s.replace(/请问|你|Dot|这个窗口|当前窗口|现在|目前|当前|这条任务|这个任务|刚才的任务/gi, '')
  if (/^(?:查看|查询)?跟进(?:状态|情况)$/.test(question)) return true
  return (
    /(?:吗|嘛|么|呢|没|没有)$|是否|有没有|是不是/.test(question) &&
    /^(?:是不是|是否|有没有)?(?:还|仍然|已经|已)?(?:正?在|继续|停止|取消|结束|有在|不再)?跟进(?:它|中|着)?了?(?:吗|嘛|呢|么|没|没有)?$/.test(
      question,
    )
  )
}

const whichDevice = (field: Field) => '你想查哪台设备的' + field + '？请说一下房间和设备名。'

// Only a direct question about one measurement is local. Recommendations,
// changes, schedules and history questions still use their own routes.
function measurementRequest(
  prompt: string,
  s: string,
  inventory: AgentItem[],
  question?: string,
  itemId?: string,
): Request | undefined {
  if (task.test(s) || /记得|上次|历史|记录|建议|适合|推荐|开到|调到|调高|调低|设置|设为|提醒|关闭|打开/.test(s)) return
  const match = /^(.*?)(目标温度|设备温度|亮度|色温|音量|开合度|开度|温度|湿度|照度|功率)(.*)$/.exec(s)
  const field = match
    ? (match[2] as Field)
    : (Object.keys(fields) as Field[]).find((key) => whichDevice(key) === question)
  if (!field) return
  if (match) {
    const suffix = match[3]
    if (!suffix && !/查看|看看|查询|告诉我|查查|查一下|想知道|[?？]/.test(prompt)) return
    if (
      suffix &&
      !/^(?:当前|现在|目前)?(?:还|仍然)?(?:是|有|是不是)?(?:多少度?|几度|怎样|怎么样|呢|[-+]?\d+(?:\.\d+)?[%度]?吗)[呀啊呢吗]?$/.test(
        suffix,
      )
    )
      return
  }
  const devices = inventory.filter((i) => i.kind === 'device')
  const { hint } = subject((match?.[1] ?? s).replace(/^那(?=它)/, ''), devices)
  const candidates = named(devices, hint)
  if ((hint && !candidates.length) || (!match && !hint)) return
  const target = candidates.length === 1 ? deviceFocus(candidates[0]) : undefined
  return { kind: 'measurement', prompt, field, target, implicit: !hint, itemId }
}

export function factRequest(
  prompt: string,
  messages: { user?: boolean; text: string }[] = [],
  proposal?: Tool,
  inventory: AgentItem[] = [],
): Request | undefined {
  const s = compact(prompt)
  if (
    /^(?:(?:请问|请|帮我|查一下|告诉我|家里|住宅|当地|现在|当前|这会儿|此刻))*(?:几点(?:钟|几分)?|什么时间|时间是多少|时间)(?:了|呀|啊|呢)*$/.test(
      s,
    )
  )
    return { kind: 'clock', prompt }
  if (asksAboutTracking(s)) return { kind: 'tracking', prompt }
  if (cancel.test(s) && !meta.test(s)) return { kind: 'stop', prompt }
  const last = messages.at(-1)
  const prior = messages.at(-2)
  const response =
    last &&
    !last.user &&
    last.text === clarification &&
    named(
      inventory.filter((i) => i.kind === 'device'),
      labelText(s.replace(confirmation, '')),
    ).length > 0
  if (response) {
    const earlier = prior?.user ? compact(prior.text) : ''
    return {
      kind: 'result',
      prompt,
      itemId: proposal?.itemId,
      direction: subject(earlier, inventory).power,
      diagnose: asksWhy(earlier),
    }
  }
  if (
    asksWhy(s) ||
    (last &&
      !last.user &&
      /受阻|执行失败|手动接管|未执行|没有执行|让位|没有下发/.test(last.text) &&
      /^(?:那|所以|到底)?(?:为什么|为何|为啥|怎么回事|怎么了|什么原因|原因呢|哪里出了问题)[呢啊呀]?$/.test(s))
  ) {
    return { kind: 'result', prompt, itemId: proposal?.itemId, diagnose: true }
  }
  const answer =
    confirmation.test(s) &&
    last &&
    !last.user &&
    /查|核对|确认|哪(?:个|一盏|盏|台|一步)/.test(last.text) &&
    /状态|读数|结果|执行|回执|关了|开了|设备|哪(?:个|一盏|盏|台)/.test(last.text)
  if (explicitFollow(s)) return { kind: 'follow', prompt, itemId: proposal?.itemId }
  // A model can recognise a paraphrase we haven't seen. A proposed lookup
  // may only lead to a fresh read. Resolve the name separately below.
  if (proposal?.tool === 'task_result' && !personalRequest(prompt) && !/假如|如果|假设|举例|比如/.test(s))
    return { kind: 'result', prompt, itemId: proposal.itemId, diagnose: meta.test(s) || undefined }
  if (meta.test(s) || greeting.test(s) || /改成|改到|换成|调整|重新发布/.test(s)) return
  if (personalRequest(prompt) || /(?:保持|设为|设成|调成|调到|切换到|改为).*(?:开着|关着|状态)$/.test(s)) return
  const measurement = measurementRequest(prompt, s, inventory, last?.user ? undefined : last?.text, proposal?.itemId)
  if (measurement) return measurement
  const responding =
    last &&
    !last.user &&
    last.text === stateClarification &&
    (confirmation.test(s) ||
      named(
        inventory.filter((i) => i.kind === 'device'),
        labelText(s),
      ).length > 0)
  if (asksForState(s) || responding || (answer && asksForState(compact(last.text))))
    return { kind: 'state', prompt, itemId: proposal?.itemId }
  if (answer || status.test(s) || lookup.test(s) || /执行结果|回执/.test(s))
    return { kind: 'result', prompt, itemId: proposal?.itemId }
}

// History, a model suggestion or a bare device confirmation cannot authorize a new operation.
export function readOnlyTurn(prompt: string) {
  const s = compact(prompt)
  return (
    !!factRequest(prompt) ||
    greeting.test(s) ||
    /为什么|怎么回事|什么意思|无效|报错|出错|解释/.test(s) ||
    (confirmation.test(s) && !/把.*(?:开|关)|帮我|现在|改为|改成|改到/.test(s))
  )
}

export function taskContextNeeded(prompt: string) {
  const s = compact(prompt)
  return (
    /(?:刚才|刚刚|之前|上次|那条|这条|上一个|那个|这个|接着|继续|它|流程|任务|定时|执行|结果|回执|办好|办完|生效)/.test(
      s,
    ) ||
    confirmation.test(s) ||
    status.test(s)
  )
}

export function sameFactAccess(before: Dashboard, next: Dashboard) {
  const same = (['enabled', 'dot', 'inventory', 'schedule', 'control', 'physical'] as const).every(
    (key) => !!before.tools[key] === !!next.tools[key],
  )
  return same && next.tools.enabled && next.tools.dot && before.zone === next.zone && before.revision === next.revision
}

const clarification = '你想查哪台设备或哪一步？请说一下房间、设备名或具体时刻。'
const stateClarification = '你想查哪台设备的状态？请说一下房间和设备名。'
const missing = '没有核对到本次对话发布的任务。可以在「定时任务」查看，也可以告诉我设备名称来查读数。'
const changed = '原任务或设备已变化，无法继续核对这次执行结果。'
const unavailable = '目前没有可核实的开关读数。'
const minutes = /(\d{1,2}):(\d{2})/
const receiptGraceMinutes = 15
const labelText = (s: string) => compact(s).replaceAll('的', '')

// A room or device name can itself contain an action, e.g. 玄关 or 开关.
// Mask the longest inventory label before interpreting the surrounding words.
function subject(s: string, items: AgentItem[]) {
  const clause = labelText(s.replace(minutes, '').replace(/^那(?=为|没|怎么|为何|它)/, ''))
  const labels = items.flatMap((i) => [i.name, i.typeName, i.room, i.room + i.name, i.room + i.typeName])
  const label = labels
    .map(labelText)
    .filter((v) => v && clause.includes(v))
    .sort((a, b) => b.length - a.length)[0]
  const surrounding = label ? clause.replace(label, '\0') : clause
  const close = /关|灭|熄/.test(surrounding)
  const power = close === /开|亮/.test(surrounding) ? undefined : !close
  const hint = surrounding
    .replace(new RegExp(report.source, 'g'), '')
    .replace(
      /为什么|为何|为啥|怎么回事|怎么了|咋回事|什么情况|哪里出了问题|什么原因|原因|按时|如期|准时|自动|没能|未能|失败|受阻|被拒绝|被拦截|让位|出错|启动|运行|反应|动作|刚刚|咋|未|那就/g,
      '',
    )
    .replace(/什么|怎么样|如何|还是|这会儿|此刻|读数|昨天|此时|这盏|那盏|这台|那台|亮不亮|嘛/g, '')
    .replace(
      /请问|麻烦|帮我|帮忙|我想知道|我想查|我说的|是的|没错|就是|对的?|刚才|刚刚|现在|目前|当前|之前|刚设|今天|这条|那条|那个|这个|最后|一下|完成|定时|任务|计划|流程|步骤|执行|回执|结果|状态|查查|查询|查看|看看|核对|确认|成功|进度|有没有|是不是|到底|已经|是否|开着|关着|打开|关闭|开启|关掉|关上|熄灭|以后|之后|然后|一声|知道|怎么|还没|你|我|它|把|请|等|的|是|在|关|开|灭|亮|还|好|了|吗|没|有|么|呢|呀|啊|完|时|后|着|查|过|再|就|吧|嗯/g,
      '',
    )
    .replace('\0', label ?? '')
  return { hint, power }
}
function named(items: AgentItem[], hint: string) {
  if (!hint) return []
  const names = (i: AgentItem) => [i.name, i.typeName].map(labelText)
  const exact = items.filter((i) => names(i).some((v) => hint === v || hint === labelText(i.room) + v))
  if (exact.length) return exact
  // Keep all matches for shortened names. An alias must never choose
  // between two physical lamps or override an exact display name.
  const short = (s: string) => s.replace(/智能/g, '')
  const aliases = items.filter((i) =>
    names(i).some((v) => short(v) && (short(hint) === short(v) || short(hint) === labelText(i.room) + short(v))),
  )
  if (aliases.length) return aliases
  return items.filter((i) => {
    const room = labelText(i.room)
    const suffix = hint.startsWith(room) ? hint.slice(room.length) : hint
    return !!suffix && names(i).some((v) => v.endsWith(suffix))
  })
}

// Keep natural filler around an unambiguous label for diagnostic reads.
// This must not participate in resolving writes or subscriptions. In
// particular a proposed index never breaks a tie between household items.
function mentionedDevices(devices: AgentItem[], prompt: string) {
  const text = labelText(prompt)
  const rooms = new Set(devices.map((i) => labelText(i.room)).filter((room) => room && text.includes(room)))
  if (rooms.size > 1) return []
  const labels = devices
    .flatMap((i) => [labelText(i.name), labelText(i.name).replaceAll('智能', '')])
    .filter((label) => label.length >= 2 && text.includes(label))
  // Prefer the full name over its own substring. Keep distinct mentions ambiguous.
  const hits = new Set(labels.filter((label) => !labels.some((other) => other !== label && other.includes(label))))
  if (hits.size !== 1) return []
  return devices.filter(
    (i) =>
      (!rooms.size || rooms.has(labelText(i.room))) &&
      (hits.has(labelText(i.name)) || hits.has(labelText(i.name).replaceAll('智能', ''))),
  )
}

function reading(data: Dashboard, item: AgentItem) {
  const label = routineTargetName(item) + '：'
  const stamp = item.updated ? Date.parse(item.updated) : NaN
  if (
    item.status !== 'normal' ||
    typeof item.on !== 'boolean' ||
    !Number.isFinite(stamp) ||
    stamp > Date.parse(data.now)
  )
    return label + unavailable
  const at = homeTime(data, new Date(stamp))
  const date = at.date === homeTime(data).date ? '' : at.date + ' '
  return label + '最近一次读数为' + onText(item.on) + '（' + date + minuteText(at.minute) + '）。'
}

// Focus carries identity only. Read the value and timestamp again every turn.
function deviceFocus({ id, room, roomHash, name, typeKey }: AgentItem): DeviceFocus {
  return { id, room, roomHash, name, typeKey }
}

export function focusedDevice(data: Dashboard, focus?: DeviceFocus) {
  return (
    focus &&
    data.items.find(
      (i) =>
        i.kind === 'device' &&
        i.id === focus.id &&
        i.room === focus.room &&
        i.roomHash === focus.roomHash &&
        i.name === focus.name &&
        i.typeKey === focus.typeKey,
    )
  )
}

export function measurementDevice(request: Request, data: Dashboard, previous?: DeviceFocus) {
  if (request.kind !== 'measurement' || !data.tools.enabled || !data.tools.dot || !data.tools.inventory) return
  const item = focusedDevice(data, request.implicit ? previous : request.target)
  if (item && (!request.itemId || item.id === request.itemId)) return item
}

function readingAnswer(data: Dashboard, item: AgentItem): Answer {
  return { text: reading(data, item), focus: deviceFocus(item) }
}

function routineFor(data: Dashboard, id?: string) {
  if (!id || !data.tools.schedule) return
  const matches = data.routines?.filter((r) => r.id === id)
  return matches?.length === 1 ? matches[0] : undefined
}
export function currentRoutine(r: Routine, id: string | undefined, accessRevision: string | undefined, zone: string) {
  return r.id === id && r.zone === zone && (!('access' in r) || r.access === accessRevision)
}
export function signature(r: Routine) {
  return JSON.stringify([
    r.zone,
    r.start,
    r.repeat,
    r.date,
    'access' in r && r.access,
    r.actions.map((a, n) => {
      const i = r.targets[n]
      return [a.itemId, a.minute, a.on, i.room, i.name, i.type, 'stamp' in i && i.stamp]
    }),
  ])
}
export function validTargets(data: Dashboard, r: Routine) {
  return (
    r.zone === data.zone &&
    !!r.actions.length &&
    r.targets.length === r.actions.length &&
    r.actions.every((a, n) => {
      const target = r.targets[n]
      const item = data.items.find((i) => i.id === a.itemId)
      return (
        item?.kind === 'device' &&
        item.name === target.name &&
        item.room === target.room &&
        item.typeKey === target.type &&
        Number.isInteger(a.minute) &&
        a.minute >= 0 &&
        a.minute < 1440 &&
        typeof a.on === 'boolean' &&
        (!n || a.minute >= r.actions[n - 1].minute)
      )
    })
  )
}
function occurrence(r: Routine, today: string) {
  if (r.repeat === 'once') return r.date
  const first = r.start > today ? r.start : today
  for (let i = 0; i < 7; i++) {
    const date = new Date(Date.parse(first + 'T00:00:00Z') + i * 86400000)
    const weekend = [0, 6].includes(date.getUTCDay())
    if (r.repeat === 'daily' || weekend === (r.repeat === 'weekends')) return date.toISOString().slice(0, 10)
  }
}

// Both operands are already in the household's civil time. Count calendar
// minutes across midnight without interpreting a date in the browser's zone.
export function minutesUntil(now: ReturnType<typeof homeTime>, date: string, minute: number) {
  return (Date.parse(date) - Date.parse(now.date)) / 60000 + minute - now.minute
}

// Scheduler records a single occurrence and a count of the successful prefix,
// including when another action in that same minute is blocked.
function proof(r: Routine, date: string, today: string, minute: number) {
  if (r.lastDate && r.lastDate > date) return
  if (r.lastDate !== date) return { completed: 0 }
  const { completed, lastSlot, status, actions } = r
  const next = actions[completed]?.minute
  if (
    date > today ||
    (date === today && lastSlot > minute) ||
    !Number.isInteger(completed) ||
    completed < 0 ||
    completed > actions.length ||
    (completed > 0 && actions[completed - 1].minute > lastSlot)
  )
    return
  if (
    (status === 'ok' &&
      completed > 0 &&
      lastSlot === actions[completed - 1].minute &&
      (next === undefined || next > lastSlot)) ||
    (status === 'missed' && !completed && lastSlot === -1) ||
    ((status === 'missed' || status === 'blocked' || status === 'running') && next === lastSlot)
  )
    return { completed, status }
}

function describe(data: Dashboard, r: Routine, target: FollowTarget, follow: boolean): Answer {
  const { date, step } = target
  const now = homeTime(data)
  const action = step === undefined ? undefined : r.actions[step]
  const item = action && data.items.find((i) => i.id === action.itemId)
  const goal = step ?? r.actions.length - 1
  const count = proof(r, date, now.date, now.minute)
  if (!count) return { text: '回执与这次计划不一致，暂时无法确认是否执行。' }
  const { completed, status } = count
  const slot = r.actions[goal].minute
  const when = date === now.date ? '' : date + ' '
  const label =
    action && item
      ? when + minuteText(action.minute) + ' ' + onText(action.on) + routineTargetName(item)
      : when + '「' + r.title + '」已完成 ' + completed + '/' + r.actions.length + ' 步'
  const answer = (state: string) => label + '：' + state + '。' + (item ? '\n' + reading(data, item) : '')
  const done = (state: string): Answer => ({ text: answer(state), finished: target })
  if (completed > goal)
    return done(
      (r.recovered?.includes(goal) ? '你确认后已补执行，' : '') +
        '已收到成功回执' +
        (r.paused ? '，任务目前已暂停' : ''),
    )
  if (status === 'blocked') {
    const result = done(blockedSummary(r, step === completed))
    if (r.block?.code === 'manual_yield')
      result.context =
        '上次核对的任务因本人手动接管而让位，未下发该步。只解释这一机制，补执行需用户在应用内确认，当前状态须重新核对。'
    return result
  }
  if (status === 'missed') return done('已错过执行时间')
  if (r.paused) return done('任务已暂停')
  if (item && (item.status !== 'normal' || item.schedulable === false)) return done('设备当前不可用，无法核实执行结果')
  const next = r.actions[completed].minute
  const pending =
    status === 'running'
      ? slot === r.lastSlot
        ? '执行中，尚未收到最终回执'
        : '前面的步骤执行中，这一步还没有回执'
      : date > now.date || (date === now.date && next > now.minute)
        ? '还没到执行时间' + (step === completed ? '' : '，下一步在 ' + minuteText(next))
        : '尚未收到执行回执'
  const text = answer(pending)
  if (minutesUntil(now, date, slot) < -receiptGraceMinutes)
    return { text: text + ' 这次执行已过期，请在「定时任务」核对。', finished: target }
  if (!follow) return { text }
  return {
    text:
      text +
      '\n我会在这个 Dot 窗口跟进这次回执。切到其他浏览器标签页时暂停，关闭窗口或切换到智能助手后停止。不会发送系统通知。',
    follow: target,
  }
}

export function followResult(target: FollowTarget, data: Dashboard) {
  const r = routineFor(data, target.id)
  if (!r || !validTargets(data, r) || target.signature !== signature(r)) return changed
  const answer = describe(data, r, target, true)
  return answer.follow ? undefined : answer.text
}

export function readDotFact(
  request: Request,
  data: Dashboard,
  receipt?: string,
  accessRevision?: string,
  { focus, following, readings }: { focus?: DeviceFocus; following?: boolean; readings?: Reading[] } = {},
): Answer {
  const { kind, prompt, itemId } = request
  if (kind === 'clock') return { text: '家里现在是 ' + minuteText(homeTime(data).minute) + '。' }
  if (!data.tools.enabled || !data.tools.dot) return { text: '需要启用 Dot 才能查询定时任务的执行回执。' }
  if (kind === 'tracking')
    return {
      text:
        following && data.tools.inventory && data.tools.schedule
          ? '这个窗口正在跟进任务回执。你可以点「停止跟进」，原任务不受影响。'
          : '这个窗口没有正在跟进的任务。',
    }
  const now = homeTime(data)
  if (!data.tools.inventory) return { text: '目前没有读取物品与状态的权限。' }
  if (request.kind === 'measurement') {
    const item = measurementDevice(request, data, focus)
    if (!item) return { text: whichDevice(request.field) }
    const samples = readings?.filter((r) => r.key === fields[request.field])
    const sample = samples?.length === 1 ? samples[0] : undefined
    const valid =
      item.status === 'normal' &&
      sample &&
      sample.source !== 'timeout' &&
      typeof sample.value === 'number' &&
      Number.isFinite(sample.value) &&
      Date.parse(sample.at) <= Date.parse(data.now)
    const value = valid
      ? '最近一次读数 · ' + readText(sample, data.zone)
      : '目前没有可核实的' + request.field + '读数。'
    return { text: routineTargetName(item) + '：' + value, focus: deviceFocus(item) }
  }
  const s = compact(prompt)
  const follow = kind === 'follow'
  const devices = data.items.filter((i) => i.kind === 'device')
  const parsed = subject(s, devices)
  const { hint } = parsed
  const power = parsed.power ?? request.direction
  let r = routineFor(data, receipt)
  // Do not resolve a pronoun from the last published schedule. That anchor
  // can outlive a device question, a topic change and even a page reload.
  const implicit = !hint && !confirmation.test(s) && !task.test(s)
  const previous = focusedDevice(data, focus)
  if (implicit && !previous && (focus || /它|这盏|那盏|这台|那台/.test(s)) && !request.diagnose)
    return { text: stateClarification }
  let matches = implicit && previous ? [previous] : named(devices, hint)
  if (!matches.length && hint && kind === 'result' && (request.diagnose || itemId))
    matches = mentionedDevices(devices, prompt)
  if (kind === 'state' || (kind === 'result' && implicit && previous && !request.diagnose)) {
    const generic = /^(灯|风扇|窗帘|窗户)$/.test(hint)
    const item =
      matches.length === 1 ? matches[0] : generic && previous && matches.includes(previous) ? previous : undefined
    if (!item || (itemId && item.id !== itemId)) return { text: stateClarification }
    return readingAnswer(data, item)
  }
  if (!hint && confirmation.test(s) && !task.test(s) && !status.test(s)) return { text: clarification }
  // A generic "灯" can refer to a single lamp in this task, but a user-supplied
  // name or room must never be overridden by a suggested ID.
  const candidates =
    r && matches.length > 1 && /^(灯|窗帘|风扇|窗户)$/.test(hint)
      ? matches.filter((i) => r?.actions.some((a) => a.itemId === i.id))
      : matches
  const item = candidates.length === 1 ? candidates[0] : undefined
  if ((hint && !item) || (itemId && !devices.some((i) => i.id === itemId)) || (item && itemId && item.id !== itemId))
    return { text: clarification }
  if (!r && !receipt && item && request.diagnose && task.test(s) && data.tools.schedule) {
    const tasks = data.routines?.filter(
      (v) =>
        v.lastDate === now.date &&
        v.status === 'blocked' &&
        v.actions[v.completed]?.itemId === item.id &&
        (power === undefined || v.actions[v.completed].on === power),
    )
    if (tasks?.length === 1 && currentRoutine(tasks[0], tasks[0].id, accessRevision, data.zone)) {
      r = tasks[0]
      receipt = r.id
    }
  }
  const stateOnly = (): Answer => {
    if (follow || !item) return { text: missing }
    const reading = readingAnswer(data, item)
    if (request.diagnose) reading.text = '没有核对到匹配的任务回执，暂时无法确定原因。\n' + reading.text
    return reading
  }
  if (!r) return stateOnly()
  if (!currentRoutine(r, receipt, accessRevision, data.zone) || !validTargets(data, r)) return { text: changed }
  const time = s.match(minutes)
  if (time && (+time[1] > 23 || +time[2] > 59)) return { text: clarification }
  const steps = r.actions.flatMap((a, i) =>
    (!item || a.itemId === item.id) &&
    (power === undefined || a.on === power) &&
    (!time || a.minute === Number(time[1]) * 60 + Number(time[2]))
      ? [i]
      : [],
  )
  if (!steps.length) return stateOnly()
  const whole = !item && !time && power === undefined && /任务|流程|计划|执行|结果|完成|回执/.test(s)
  const failed = !follow && r.status === 'blocked' && steps.includes(r.completed) && (request.diagnose || !!item)
  if (steps.length > 1 && !whole && !failed) return { text: clarification }
  const step = steps.length === 1 ? steps[0] : failed ? r.completed : undefined
  if (itemId && (step === undefined || r.actions[step].itemId !== itemId)) return { text: clarification }
  // A just-finished recurring action can belong to yesterday. Only use the
  // recorded occurrence when the question actually refers to that time.
  const last = r.lastDate
  const slot = r.actions[step ?? r.actions.length - 1].minute
  const previousDate =
    last &&
    last < now.date &&
    ((/昨天/.test(s) && minutesUntil(now, last, now.minute) === -1440) ||
      (/刚才|刚刚/.test(s) && minutesUntil(now, last, slot) >= -receiptGraceMinutes))
  if (/昨天/.test(s) && !previousDate) return { text: '没有核对到昨天的执行回执。' }
  const date = previousDate ? last : occurrence(r, now.date)
  if (!date) return { text: changed }
  if (/今天/.test(s) && date !== now.date) return { text: '没有核对到今天的执行回执。' }
  const answer = describe(data, r, { id: r.id, date, step, signature: signature(r) }, follow)
  const resolved = item ?? (step !== undefined ? devices.find((i) => i.id === r.actions[step].itemId) : undefined)
  if (resolved && !follow) answer.focus = deviceFocus(resolved)
  return answer
}
