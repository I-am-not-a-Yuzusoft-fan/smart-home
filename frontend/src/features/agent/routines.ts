import {
  minuteText,
  onText,
  type AgentItem,
  type Dashboard,
  type Routine,
  type RoutineDraft,
  type RoutineAction,
} from './client'
import {
  afterDelay,
  clock,
  type ClockPeriod,
  clockReading,
  delay,
  expired,
  homeTime,
  numberWord,
  onceDate,
  spokenMinute,
} from './intent'

export const repeatLabel = { daily: '每天', weekdays: '工作日', weekends: '周末', once: '仅一次' }
export function routineTargetName({ room, name }: { room: string; name: string }) {
  return !room || name.startsWith(room) ? name : room + '的' + name
}
export function describeRoutine(r: Routine) {
  return [
    r.title,
    repeatLabel[r.repeat],
    r.date,
    ...r.actions.map((a, n) => minuteText(a.minute) + ' ' + onText(a.on) + routineTargetName(r.targets[n])),
  ]
    .filter(Boolean)
    .join(' · ')
}
export function draftOf({ title, repeat, date, actions }: RoutineDraft): RoutineDraft {
  return { title, repeat, date, actions }
}
const light = ['lamp', 'ceiling_light', 'desk_lamp', 'light_strip', 'mijia_desk_lamp']
const aliases: Record<string, string[]> = {
  灯: light,
  灯光: light,
  灯具: light,
  主灯: ['ceiling_light'],
  吸顶灯: ['ceiling_light'],
  台灯: ['desk_lamp', 'mijia_desk_lamp'],
  床头灯: ['lamp'],
  灯带: ['light_strip'],
  风扇: ['fan'],
  落地扇: ['fan'],
  电风扇: ['fan'],
  加湿器: ['humidifier'],
  净化器: ['purifier'],
  空气净化器: ['purifier'],
  窗帘: ['curtain'],
  窗: ['smart_window'],
  窗户: ['smart_window'],
  推窗器: ['smart_window'],
  电动窗: ['smart_window'],
  电动推窗器: ['smart_window'],
}
const normalized = (text: string) =>
  text
    .normalize('NFKC')
    .replace(/\s/g, '')
    .replace(/^\$routines/, '')
    .replace(/^(?:麻烦你?|请你|帮我|请(?!问)|给我)+/, '')
    .replace(/^从现在(?:起|开始)(?:计时)?[,。]?/, '')
    .replace(/^(?:(?:那就?|然后|好的?)[,。]?|你(?=到|等|在))+(?=请|帮我|到|等|在|[\d零一二两三四五六七八九十])/, '')
    .replace(/谢谢(?:你)?[!。]?$/, '')
    .replace(/每?周一到周五/g, '工作日')
    .replace(/每周末/g, '周末')
    .replace(/每晚/g, '每天晚上')
    .replace(/每早/g, '每天早上')
    .replace(/今晚/g, '今天晚上')
    .replace(/明晚/g, '明天晚上')
    .replace(/明早/g, '明天早上')
    .replace(new RegExp('(' + clock.source + ')(?:的时候|时候?)', 'g'), '$1')
const day = /明天|今天|后天|\d{4}-\d{2}-\d{2}/
const isReminder = /提醒|记住|记得|记下|闹钟|叫我|通知我|喊我|建议我/
// Even a duration we cannot schedule (seconds, missing anchor) must
// prevent a timed control from falling through to an immediate switch.
const durationUnit = /[\d零一二两三四五六七八九十百千万半]+个?半?(?:分钟|小时|秒钟?|刻钟)/
export const reminderOnly = (s: string) => isReminder.test(s)
export function hasRoutineTime(text: string) {
  const s = normalized(text).replace(/(高|低|大|小|亮|暗|暖|冷|快|慢|强|弱|柔和)一点/g, '$1')
  return (
    clock.test(s) ||
    minuteOfHour.test(s) ||
    explicitMinute.test(s) ||
    delay.test(s) ||
    durationUnit.test(s) ||
    day.test(s) ||
    /每天|每日|工作日|周末|仅一次|每周|星期|礼拜|周[一二三四五六日天1-7]/.test(s)
  )
}
// A clock fragment like "十分钟后" is a duration. "十分的时候" inherits
// the residential hour. Do not match the minute of 11:10 or words like 十分之一.
const minuteOfHour =
  /(?:^|等到|到|在|[,。]|(?:本|[这下]一?个?|每个?)小时的?)([\d零一二两三四五六七八九十百千万]+)分(?:的时候|时候|时|(?=[,。]|把|请|帮我|关|开|拉|打开|启动|熄灭|执行|提醒|再把|准时))/
const explicitMinute = /[\d零一二两三四五六七八九十百千万]+分(?:的时候|时候|时)/
const immediateStep =
  /(?:现在|马上|立即|立刻|赶紧)(?:就|先|再|请|帮我|给我)*(?:(?:把|将)[^,。;!?]{1,40})?(?:开|关|拉开|拉上|打开|启动|停止|熄灭)/
function withHomeHour(cal: Exclude<ReturnType<typeof calendar>, string>, data: Dashboard) {
  const body = cal.body.replace(requestStart, '').replace(/^定时任务[,。]?/, '')
  const ref = body.match(minuteOfHour)
  if (!ref && !clock.test(body) && explicitMinute.test(body)) return '请说明完整的执行时刻。'
  if (!ref) return cal
  if (
    (cal.date && cal.date !== '今天') ||
    (cal.repeat && cal.repeat !== 'once') ||
    /每个?小时/.test(body) ||
    clock.test(body) ||
    delay.test(body) ||
    body.match(new RegExp(minuteOfHour, 'g'))?.length !== 1
  )
    return '请分别说明每一步的完整时刻。'
  const n = numberWord(ref[1])
  if (!Number.isInteger(n) || n < 0 || n > 59) return '分钟应在 0 到 59 之间。请说一下完整的时刻。'
  const now = homeTime(data)
  const slot = now.minute - (now.minute % 60) + n + (ref[0].startsWith('下') ? 60 : 0)
  if (slot <= now.minute)
    return '住宅现在是 ' + minuteText(now.minute) + '，本小时的 ' + minuteText(slot) + ' 已到。请说明目标时刻。'
  if (slot >= 1440 && cal.date) return '下个小时已是明天，请确认执行日期和时刻。'
  return {
    body: body.replace(minuteOfHour, minuteText(slot % 1440)),
    date: slot >= 1440 ? '明天' : '今天',
    repeat: 'once' as const,
  }
}
const event = /到家|回家|离家|出门/
const completedEvent =
  /^(?:我(?:们)?)?(?:(?:刚刚?|刚才|已经?|终于|现在)(?:到家|回家|离家|出门)(?:了|啦|咯|喽)?|(?:到家|回家|离家|出门)(?:了|啦|咯|喽))[,。!]*/
const present = /^(?:(?:现在|马上|立即|立刻|赶紧)(?:就)?[,。!]*|请你?|帮我|麻烦你?|给我)+/
const sceneRequest = /流程|计划|方案|安排|配置|定制|规划|设计|模式/
const proposalRequest = /新增|添加|增加|再加|补上|建议|推荐|换成|改成|替换|提前|推迟|以后|之后|之前|睡前|稍后/
const habit = /^我(?:们)?(?:一般|通常|平时|习惯|每天|刚才|刚刚?|已)/
const currentState = /已经|正在|开着|关着|亮着|是(?:开|关|亮)的/

// An arrival is either a completed event, a future condition, or context for
// a requested scene. Only the last of these can supply a default schedule.
function routineIntent(s: string, editing = false) {
  if (isReminder.test(s)) return 'other'
  const request = s.replace(completedEvent, '')
  const scene = event.test(request) && sceneRequest.test(request)
  const action = operation.test(request) || /调|亮度|温度|风速/.test(request)
  const planning = scene || /流程|定时|预约|自动|日程|计划/.test(request)
  const timed = hasRoutineTime(request)
  if (!planning && !proposalRequest.test(request)) {
    if (!timed && currentState.test(request)) return 'present'
    if (event.test(request) && !action) return 'present'
    if (
      habit.test(request) &&
      !/帮我|请|麻烦|给我/.test(request) &&
      !request
        .split(pause)
        .slice(1)
        .some((part) => instruction(part).on !== undefined)
    )
      return 'present'
  }
  if ((timed || planning) && (action || scene || /流程/.test(request))) return 'schedule'
  if (request !== s || present.test(request)) return 'present'
  if (event.test(request) && action) return 'schedule'
  if (proposalRequest.test(request)) return 'other'
  if ((!editing && instruction(request).on !== undefined) || (action && /现在|马上|立刻|立即/.test(request)))
    return 'present'
  return 'other'
}

export function wantsRoutine(text: string) {
  return routineIntent(normalized(text)) === 'schedule'
}

export function immediateControlText(text: string) {
  const s = normalized(text)
  if (/^\s*\$/.test(text) || discussion.test(s) || routineIntent(s) !== 'present') return text
  const command = s
    .replace(completedEvent, '')
    .replace(present, '')
    .replace(/[。!]+$/, '')
  return instruction(command).on === undefined ? text : command
}

// The API stores one calendar per routine, but a different clock time on each step.
function calendar(s: string) {
  if (/每周|(?:周|星期|礼拜)[一二三四五六日天1-7]/.test(s))
    return '暂不支持指定每周某一天执行。可选择工作日、周末、每天，或按日期仅执行一次。'
  const dates = [...new Set(s.match(new RegExp(day, 'g')))]
  const repeats = new Set<RoutineDraft['repeat']>()
  if (/工作日/.test(s)) repeats.add('weekdays')
  if (/周末/.test(s)) repeats.add('weekends')
  if (/每天|每日/.test(s)) repeats.add('daily')
  if (dates.length || /仅一次/.test(s)) repeats.add('once')
  if (dates.length > 1 || repeats.size > 1) return '一个任务只能使用同一日期和周期，请分开安排。'
  const body = s.replace(new RegExp(day, 'g'), '').replace(/工作日|周末|每天|每日|仅一次/g, '')
  return { body, date: dates[0], repeat: repeats.values().next().value }
}

function readTime(text: string, period?: ClockPeriod) {
  const match = text.match(clock)
  if (!match) return
  const at = clockReading(match, period)
  if ('problem' in at) return { minute: NaN, period, endOfDay: false, problem: at.problem }
  return { ...at, problem: undefined }
}

const clean = (s: string) => s.normalize('NFKC').replace(/[\s的·]/g, '')
const scopeWords = /全部|所有|全屋|全家|每一盏|每一台|各个房间|每个房间|都/g
// Scope the entire noun phrase before looking at schedulability. A missing room,
// an ambiguous name or a disabled device must never expand to every available lamp.
type TargetIssue = { message: string; explicit: boolean }
function targets(
  phrase: string,
  items: AgentItem[],
  previous: AgentItem[] = [],
  single = false,
): AgentItem[] | TargetIssue {
  const reference = phrase.match(/^(?:它|这个|那个|[这那一](?:盏|台|件|只|个)(.*))$/)
  if (reference || phrase === '它们') {
    const noun = reference?.[1]
    const fits =
      !noun ||
      previous.every(
        (i) => clean(i.name) === noun || (Object.hasOwn(aliases, noun) && aliases[noun].includes(i.typeKey)),
      )
    if (fits && (reference ? previous.length === 1 : previous.length > 0)) return previous
    return { message: '请明确指的是哪件设备，可以加上房间和名称。', explicit: true }
  }
  // A repeated bare category refers to the same group unless a new scope is stated.
  if (previous.length && Object.hasOwn(aliases, phrase)) {
    const subset = previous.filter((i) => aliases[phrase].includes(i.typeKey))
    if (subset.length) return subset
  }
  const result = new Set<AgentItem>()
  const fullName = items.some((i) => clean(i.name) === phrase || clean(i.room + i.name) === phrase)
  const names = fullName ? [phrase] : phrase.split(/、|以及|和|跟/)
  for (const raw of names) {
    const label = clean(raw)
      .replace(scopeWords, '')
      .replace(/可定时|可用/g, '')
    if (!label) return { message: '请说明是哪件设备。', explicit: false }
    const room = items
      .map((i) => clean(i.room || ''))
      .filter((r) => r && label.startsWith(r))
      .sort((a, b) => b.length - a.length)[0]
    const noun = room ? label.slice(room.length) : label
    const pool = items.filter((i) => !room || clean(i.room) === room)
    const matches = (name: string) => !!name && (clean(name) === label || clean(name) === noun)
    const named = pool.filter((i) => matches(i.name))
    const category = Object.hasOwn(aliases, noun) ? aliases[noun] : undefined
    const all = !!raw.match(scopeWords)
    const specific = named.length && !(category && (all || (category === light && noun === label)))
    const candidates = specific ? named : pool.filter((i) => matches(i.typeName) || category?.includes(i.typeKey))
    if (single && candidates.length > 1) return { message: '请补充房间或完整设备名。', explicit: true }
    const available = candidates.filter((i) => i.schedulable)
    const collective = all || (!specific && category === light)
    if (!available.length || (!collective && available.length !== candidates.length))
      return {
        message: '没有找到可定时的「' + raw + '」，请核对房间、名称或设备权限。',
        explicit:
          names.length > 1 ||
          !!room ||
          !!category ||
          !!named.length ||
          /^.{0,6}(?:房|厅|卧|阳台|卫生间|浴室|玄关|车库)/.test(label),
      }
    if (!collective && available.length > 1)
      return { message: '有多件「' + raw + '」，请补充房间或完整名称，也可以明确说全部。', explicit: true }
    for (const i of available) result.add(i)
  }
  return [...result]
}

const operation = /打开|开启|启动|拉开|全开|关闭|关掉|关上|停止|关停|熄灭|拉上|全关|开|关/
const before = new RegExp('^(?:' + operation.source + ')')
const after = new RegExp('(?:' + operation.source + ')$')
function instruction(text: string, items: AgentItem[] = []) {
  const body = clean(text.replace(clock, ''))
    .replace(/^(?:请你?|帮我|麻烦你?|给我|把|将|让|先|再|在|定时|自动|准时|执行|只)+/, '')
    .replace(/(?:时间|步骤|时候|吧|一下|在|了)+$/, '')
  // Whole inventory names take precedence over verb fragments. In
  // “把开关打开” the final verb is the command, not the first character.
  const named = (name: string) => !!name && items.some((i) => clean(i.name) === name || clean(i.room + i.name) === name)
  const start = body.match(before)
  const end = body.match(after)
  const leadingName = end && named(body.slice(0, end.index))
  if (named(body) || (leadingName && start && named(body.slice(start[0].length))))
    return { subject: body, on: undefined, ambiguousDirection: true }
  const verb = leadingName ? end : (start ?? end)
  const subject = verb ? body.replace(verb.index === 0 ? before : after, '') : body
  return { subject: subject.replace(/^一下|在$/g, ''), on: verb ? /开|启动/.test(verb[0]) : undefined }
}

// An automatically selected day follows a corrected clock. A date the
// resident specified, or one computed from an elapsed delay, stays fixed.
export function inferredRoutineDate(text: string) {
  const s = normalized(text)
  return clock.test(s) && !day.test(s) && !delay.test(s)
}

// Navigation is a UI decision. Only a standalone request to open the
// list can replace the chat, irrespective of any model tool selection.
export function openScheduleList(text: string) {
  return /^(?:(?:查看|打开|管理|显示|列出)(?:一下)?)?(?:我的)?(?:定时任务(?:列表)?|任务列表|计划列表)吧?[。!]?$/.test(
    normalized(text),
  )
}

const correctionVerb = /^(?:改|换|调整?|变|挪)(?:到|至|成|为)?/
function reviewValue(text: string) {
  return normalized(text)
    .replace(/^(?:其他|其它|其余)(?:都)?不变,?/, '')
    .replace(/,?(?:其他|其它|其余)(?:都)?不变[。!]?$/, '')
    .replace(
      /^(?:嗯|那就?|就是|就|然后|只|再|日期|时间|执行时间|把时间|把日期|改一下|指的?是|我说的?是|我是说|我的意思是|指的就是|,)+/,
      '',
    )
    .replace(/(?:执行|吧|就好|这个时间|这个时段|就行|[。!])+$/, '')
}

// A full restatement still has to identify one device, one clock and
// one operation. Never drop trailing conditions or an extra action.
export function routineRestatement(text: string, editing = false) {
  const value = reviewValue(text)
  if (!editing && !correctionVerb.test(value)) return
  const command = value.replace(correctionVerb, '')
  if (discussion.test(command) || reminderOnly(command) || delay.test(command) || adjust.test(command)) return
  const cal = calendar(command)
  if (typeof cal === 'string' || (cal.repeat && cal.repeat !== 'once')) return
  const times = cal.body.match(new RegExp(clock, 'g'))
  if (times?.length !== 1) return
  const { subject, on } = instruction(cal.body.replace(/^的/, '').replace(/,(?=把|将|打开|开启|关闭|关掉)/, ''))
  if (on === undefined || !subject) return
  const when = reviewFragment((cal.date ?? '') + times[0])
  if (when?.kind !== 'calendar') return
  return { command, subject, on, when }
}

// Read the entire fragment. A date buried in a question, a second
// instruction or an exception is never enough to mutate a review.
export function reviewFragment(text: string) {
  const s = reviewValue(text).replace(correctionVerb, '')
  const cal = calendar(s)
  if (typeof cal === 'string') return
  const body = cal.body.replace(/^的|^在/, '')
  const time = body.match(clock)
  if ((cal.repeat || time) && (!body || time?.[0] === body))
    return { kind: 'calendar' as const, date: cal.date, repeat: cal.repeat, time }
  if (/^(?:上午|下午|凌晨|晚上|早上|中午)$/.test(body))
    return { kind: 'period' as const, period: body, date: cal.date, repeat: cal.repeat }
  const shift = body.match(/^(提前|推迟|延后|往后推|晚|早)(半|[0-9零一二两三四五六七八九十百]+)(?:个)?(小时|分钟)$/)
  if (!cal.repeat && shift) {
    const minutes = (shift[2] === '半' ? 0.5 : numberWord(shift[2])) * (shift[3] === '小时' ? 60 : 1)
    return { kind: 'shift' as const, minutes: /提前|早/.test(shift[1]) ? -minutes : minutes }
  }
  if (!cal.repeat && /^(?:开|关|打开|开启|关闭|关掉|打开它|关闭它|关掉它)$/.test(body))
    return { kind: 'power' as const, on: body.includes('开') }
}

// A new timed action may refer to a single device from a receipt. No
// title, existing task ID, date or recurrence comes from that receipt.
export function timedReference(text: string) {
  const s = normalized(text)
  if (!wantsRoutine(s) || discussion.test(s) || adjust.test(s) || reminderOnly(s)) return false
  const cal = calendar(s)
  if (typeof cal === 'string') return false
  const body = cal.body
    .replace(delay, '')
    .replace(/^[,。]/, '')
    .replace(/^(?:再|然后)/, '')
  const { subject, on } = instruction(body)
  return on !== undefined && /^(?:它|这个|那个|[这那](?:盏|台|件|只|个)(?:灯|台灯|主灯|风扇|加湿器)?)$/.test(subject)
}

export function namedReference(text: string, data: Dashboard) {
  const subject = clean(normalized(text))
    .replace(/^(?:我说|我指|指)?(?:就是|是)/, '')
    .replace(/[。!]+$/, '')
  // Check uniqueness before filtering by permissions. A disabled sibling
  // must not silently turn "灯" into the other device.
  const matched = targets(subject, data.items, [], true)
  return Array.isArray(matched) && matched.length === 1 ? matched[0] : undefined
}

export function revisionField(text: string) {
  const cal = calendar(normalized(text).replace(/(?:执行|吧)$/, ''))
  if (typeof cal === 'string') return
  if ((cal.repeat || clock.test(cal.body)) && !cal.body.replace(clock, '')) return 'calendar'
  const { on, subject } = instruction(cal.body)
  if (on !== undefined && (!subject || subject === '灯')) return 'power'
}

const pause = new RegExp('[,;。!]|然后|接着|随后|同时|并且|(?:再|并|和|以及|、)(?=把|' + operation.source + ')')
function clauses(body: string) {
  return body
    .split(pause)
    .flatMap((part) => {
      const times = Array.from(part.matchAll(new RegExp(clock, 'g')))
      const starts = [0, ...times.slice(1).map((m) => m.index)]
      return starts.map((start, n) => part.slice(start, starts[n + 1]))
    })
    .filter(Boolean)
}

function defaultScene(items: AgentItem[], home: boolean, minute: number) {
  const available = items.filter((i) => i.schedulable)
  const lamps = available.filter((i) => light.includes(i.typeKey))
  const pick = (list: AgentItem[]) => list.find((i) => i.room === '客厅') ?? list[0]
  const preferred = lamps.find((i) => i.room === '客厅' && i.typeKey === 'ceiling_light') ?? pick(lamps)
  const preset = new Set([
    ...(home ? [preferred] : lamps),
    pick(available.filter((i) => i.typeKey === 'smart_window')),
    pick(available.filter((i) => i.typeKey === 'humidifier')),
  ])
  return available
    .filter((i) => preset.has(i))
    .map((i) => ({
      itemId: i.id,
      on: home,
      minute: home && i.typeKey === 'humidifier' && minute >= 5 ? minute - 5 : minute,
    }))
}

function validate(actions: RoutineAction[]) {
  if (!actions.length) return '没有匹配的可定时设备，请核对名称和权限。'
  if (actions.length > 12) return '目标超过 12 步，请拆分流程。'
  if (actions.some((a) => !Number.isInteger(a.minute) || a.minute < 0 || a.minute > 1439))
    return '每一步都要有当天的有效时间，跨越午夜请拆成两个任务。'
  if (new Set(actions.map((a) => a.itemId + ':' + a.minute)).size !== actions.length)
    return '同一设备在同一分钟只能操作一次，请分别指定时间。'
}

function routineTitle(actions: RoutineAction[], items: AgentItem[]) {
  const ids = new Set(actions.map((a) => a.itemId))
  const first = items.find((i) => ids.has(i.id))
  const room = first?.room || ''
  const name = first?.name || first?.typeName || '设备'
  const label = name.startsWith(room) ? name : room + name
  const direction = actions.every((a) => a.on) ? '开启' : actions.every((a) => !a.on) ? '关闭' : '开关'
  const suffix = (ids.size > 1 ? '等' + ids.size + '件设备' : '') + '定时' + direction
  return (
    Array.from(label)
      .slice(0, 40 - suffix.length)
      .join('') + suffix
  )
}

function revisedTitle(from: RoutineDraft, actions: RoutineAction[], items: AgentItem[]) {
  return from.title === routineTitle(from.actions, items) ? routineTitle(actions, items) : from.title
}

// Generated labels are also replayed in chat and displayed in Scenes.
// Keep mutable calendar fields out of them. Explicit names are user data.
export function proposalTitle(draft: RoutineDraft, prompt: string, items: AgentItem[]) {
  if (/标题|改名|命名|取名|起名|叫做|叫作|名字|名为/.test(prompt)) return draft
  if (!hasRoutineTime(draft.title) && !/今早|今夜|明日|今日|明早|明晚|今晚|每晚/.test(draft.title)) return draft
  return { ...draft, title: routineTitle(draft.actions, items) }
}

const discussion =
  /不要|取消|暂停|别|假设|如果|如何|怎么|是否|吗|[?？]|能否|能不能|不(?:要|用|开|关|执行|启动)|还是|或者/
const adjust = /亮度|调节|调低|调高|调到|调成|风速|温度|色温|音量|%/
const missingTime = '请补充有效时间，例如“每天 9:00 关灯”。'
const endOfWeekday = '晚上十二点已是次日，可能改变工作日或周末的范围。请说明是哪一天的凌晨，或指定日期。'
const mismatch = '草案中的设备、时间或开关与要求不一致。请核对每个步骤，尚未发布。'
const requestStart = /^(?:请|帮我|麻烦你?|配置|安排|设置|定制|重新来|重来|另建|新建|再设|再建|一套|一个)+/
const sceneContext = /^(?:我|一般|通常|平时|下班|会|在|左右)*$/

export const addStep = /追加|新增|添加|增加|再加|加上|补上/
export const removeStep = /去掉|移除|删除|删掉|删去|删了/
const lifecycle = new RegExp(
  '(?:暂时|先)?(?:暂停|停用|停止执行|停一下|停一停|停掉|停止|取消|恢复执行|恢复|重新启用|' + removeStep.source + ')',
)
const taskName = /(?:定时|任务|流程|计划|日程)$/
const managementHelp = '请在「场景模式」或「定时任务」里选择原任务，再暂停或删除。原任务未变。'
function managementRequest(text: string) {
  const s = normalized(text)
    .replace(/^(?:把|将)/, '')
    .replace(/[。!]+$/, '')
  if (/不要|不想|不用|别|先不|假设|如果|如何|怎么|是否|吗|[?？]|能否|能不能|还是|或者/.test(s)) return
  const verb = lifecycle.exec(s)
  if (!verb) return
  const before = s.slice(0, verb.index)
  const after = s.slice(verb.index + verb[0].length).replace(/(?:一下|吧|了)+$/, '')
  if (before && after) return
  const target = (before || after).replace(/[「」“”"]/g, '')
  if (!taskName.test(target)) return
  // Unspecific “取消” stops future runs, preserving the plan. Only a clear
  // removal verb can ever offer a deletion.
  const op: 'remove' | 'pause' | 'resume' = removeStep.test(verb[0])
    ? 'remove'
    : /恢复|重新启用/.test(verb[0])
      ? 'resume'
      : 'pause'
  return { op, target }
}
export function routineManagement(text: string) {
  if (managementRequest(text)) return managementHelp
}

// Recent means this thread's persisted publication receipt. Never use list
// order, a model-supplied ID or a partial title as an alternative identity.
export function resolveRoutineManagement(text: string, list: Routine[], receipt?: string) {
  const request = managementRequest(text)
  if (!request) return
  const { op, target } = request
  const recent =
    /^(?:(?:刚才|刚刚?|之前|上次)(?:发布|创建|设定|设置)?的?(?:那个|那条|这个|这条)?|上一个|上一条|这条|那个|这个|那条)(?:定时)?(?:任务|流程|计划|日程)$/
  const candidates = recent.test(target)
    ? list.filter((r) => r.id === receipt)
    : list.filter((r) => {
        const title = normalized(r.title)
        return (
          !!title &&
          !/^(?:定时)?(?:任务|流程|计划|日程)$/.test(target) &&
          (title === target || target === title + '任务' || target === title + '定时任务')
        )
      })
  if (candidates.length !== 1) return managementHelp
  const routine = candidates[0]
  if (op === 'pause' && routine.paused) return '这条任务已经暂停。'
  if (op === 'resume' && !routine.paused) return '这条任务未暂停，原有安排保持不变。'
  if (op === 'resume' && routine.repeat === 'once') return '请到「定时任务」核对一次任务的日期和时刻，再恢复执行。'
  return { op, routine }
}

// An explicit schedule and an open-ended request for a home/away preset take
// different paths. Never add preset devices to an explicitly targeted action.
function parsePlan(
  s: string,
  data: Dashboard,
  {
    checking,
    base,
    editing,
    reference,
  }: { checking?: RoutineDraft; base?: RoutineDraft; editing?: boolean; reference?: string } = {},
): RoutineDraft | string | undefined {
  const manage = routineManagement(s)
  if (manage) return manage
  const intent = routineIntent(s, editing)
  if (intent !== 'schedule')
    return checking && intent === 'present' ? '这句话没有要求建立定时任务，未发布任何操作。' : undefined
  s = s.replace(completedEvent, '')
  if (hasRoutineTime(s) && immediateStep.test(s)) return '请把即时控制和定时任务分开说明。还没有执行任何操作。'
  const calendarRequest = calendar(s)
  if (typeof calendarRequest === 'string') return calendarRequest
  const cal = withHomeHour(calendarRequest, data)
  if (typeof cal === 'string') return cal
  if (discussion.test(s)) return '如需修改或暂停，请打开「定时任务」。未发布任何操作。'
  if (adjust.test(s)) return '定时任务目前支持开关与窗帘全开全关。请改为指定开关，或设置提醒。'
  const home = /到家|回家/.test(s)
  const away = /出门|离家/.test(s)
  const preset = home || away
  if (preset && !sceneRequest.test(s) && !clock.test(cal.body) && !delay.test(cal.body))
    return '到家和离家事件暂时不能直接触发任务，请说明要在哪个时刻执行。'
  let body = cal.body
    .replace(/(?<![\d:])(\d{1,2})(?=回家|到家)/g, '$1点')
    .replace(/(?:回家|到家|离家|出门)(?:时|后|前)?/g, '')
    .replace(requestStart, '')
    .replace(/^定时任务[,。]?/, '')
    .replace(/(?:定时)?(?:流程|方案|模式|任务)$/, '')
  const later = body.match(delay)?.[0]
  const anchoredDelay = later && body.startsWith(later)
  const relative = later ? afterDelay(later, data) : undefined
  const relativeDate = relative?.date
  if (later) {
    const prefix = body.slice(0, body.indexOf(later))
    body = body.replace(delay, '')
    if (
      !relativeDate ||
      cal.repeat ||
      clock.test(body) ||
      delay.test(body) ||
      /[.负-]$/.test(prefix) ||
      durationUnit.test(body)
    )
      return '请指定一个有效的延迟时间，或直接填写执行日期和时刻。'
  } else if (!clock.test(body) && durationUnit.test(body) && !/提前|推迟/.test(body))
    return '请说明几分钟后执行，或指定完整时刻。定时任务精确到分钟。'
  let minute = relative?.minute ?? (home ? 1020 : away ? 480 : undefined)
  const repeat = cal.repeat ?? (relative ? 'once' : (base?.repeat ?? (preset ? 'daily' : 'once')))
  let actions: RoutineAction[] = []
  const priorIds = new Set(base?.actions.map((a) => a.itemId) ?? (reference ? [reference] : []))
  let previous = data.items.filter((i) => priorIds.has(i.id))
  if (previous.length !== priorIds.size) return '原任务中的设备已变化，请核对设备后再修改。'
  let unusedTime = false
  let incomplete = false
  const unresolved: { minute: number; on?: boolean }[] = []
  let period: ClockPeriod | undefined = home ? '下午' : undefined
  let endOfDay = false
  const spoken = repeat === 'once' && !base && !preset && body.match(new RegExp(clock, 'g'))?.length === 1
  for (const clause of clauses(body)) {
    const at = readTime(clause, period)
    if (at) {
      if (at.problem) return at.problem
      if (at.endOfDay && (repeat === 'weekdays' || repeat === 'weekends')) return endOfWeekday
      if (unusedTime && minute !== at.minute) return '请补充前一个时刻需要操作的设备。'
      if (!actions.length) endOfDay = at.endOfDay
      period = at.period
      minute = spoken ? spokenMinute(clause.match(clock)!, at.minute, cal.date, data) : at.minute
      unusedTime = true
    }
    const { subject, on, ambiguousDirection } = instruction(clause, data.items)
    if (ambiguousDirection) return '请说明要打开还是关闭这件设备。'
    if (on === undefined && (!subject || (preset && sceneContext.test(subject.replace(requestStart, ''))))) continue
    const items = subject ? targets(subject, data.items, previous) : previous
    unusedTime = false
    if (checking && (minute === undefined || on === undefined || (!Array.isArray(items) && !items.explicit))) {
      // One more step needs its own action or a separate timed request.
      // A conversational aside supplies neither, even after a valid step.
      const timedRequest = at && /^(?:请你?|帮我|麻烦你?|给我).+/.test(clause.replace(clock, ''))
      if (
        !editing &&
        !preset &&
        (!later || anchoredDelay) &&
        minute !== undefined &&
        (on !== undefined || timedRequest)
      )
        unresolved.push({ minute, on })
      incomplete = true
      previous = []
      continue
    }
    if (minute === undefined) return missingTime
    if (on === undefined) return '请说明每一步要打开还是关闭哪件设备。'
    if (!Array.isArray(items)) return items.message
    if (!items.length || (base && !actions.length && !subject && items.length !== 1)) return '请指明要操作的设备。'
    if ((base || reference) && items.some((i) => !i.schedulable)) return '原任务中的设备已不可定时，请核对名称和权限。'
    if (
      base &&
      !actions.length &&
      Object.hasOwn(aliases, subject) &&
      items.length > 1 &&
      items.some((i) => !priorIds.has(i.id))
    )
      return '请指明替换后的设备范围。'
    previous = items
    for (const i of items) actions.push({ itemId: i.id, minute, on })
  }
  // The backend stores one date for the whole sequence. Sorting an overnight
  // one-off would otherwise turn "on, then off" into "off, then on".
  if (repeat !== 'daily' && actions.some((a, n) => n > 0 && a.minute < 720 && actions[n - 1].minute >= 720))
    return '前后步骤可能跨越午夜。请分成两个任务，并分别说明日期和时刻。'
  if (checking) {
    // Consume named targets first. A single proposal cannot satisfy both a
    // named lamp and another, unnamed one at the same time.
    const remaining = [...checking.actions]
    const required = [
      ...actions,
      ...unresolved.filter((a) => a.on !== undefined),
      ...unresolved.filter((a) => a.on === undefined),
    ]
    for (const a of required) {
      const index = remaining.findIndex(
        (b) =>
          (!('itemId' in a) || a.itemId === b.itemId) && a.minute === b.minute && (a.on === undefined || a.on === b.on),
      )
      if (index < 0) return mismatch
      remaining.splice(index, 1)
    }
    if (!editing && required.length && remaining.length) return mismatch
    // All steps now have unique matches. Apply normal calendar checks even
    // when one of the names came from the model.
    if (unresolved.length) actions = [...checking.actions]
  }
  if (incomplete && (!actions.length || editing)) {
    // A model may identify an unfamiliar device description without
    // changing the one unambiguous clock the family supplied.
    const singleTime = body.match(new RegExp(clock, 'g'))?.length === 1 && !/提前|推迟|左右|之前|之后|以后/.test(body)
    if (checking && !preset && !editing && minute !== undefined && (anchoredDelay || singleTime)) {
      if (checking.actions.some((a) => a.minute !== minute)) return mismatch
      if (repeat === 'once') {
        const date = relativeDate ?? onceDate(cal.date, minute, data, endOfDay)
        if (!date || expired(date, minute, data) || checking.date !== date || checking.repeat !== 'once')
          return mismatch
      }
    }
    return
  }
  if (!actions.length && preset && minute !== undefined) {
    if (home && away) return '请分别说明到家和离家的步骤。'
    if (checking) return
    actions = defaultScene(data.items, home, minute)
  } else if (unusedTime) return '请补充这个时刻需要操作的设备。'
  const problem = validate(actions)
  if (problem) return problem
  actions.sort((a, b) => a.minute - b.minute)
  const date =
    relativeDate ??
    (repeat === 'once' ? onceDate(cal.date ?? base?.date, actions[0].minute, data, endOfDay && !!cal.date) : undefined)
  if (repeat === 'once' && (!date || expired(date, actions[0].minute, data)))
    return '这个日期无效或执行时刻已到，请明确一个将来的日期和时刻。'
  const title = base
    ? revisedTitle(base, actions, data.items)
    : home
      ? '回家流程'
      : away
        ? '离家流程'
        : routineTitle(actions, data.items)
  return { title, repeat, date, actions }
}

export function localRoutine(text: string, data: Dashboard, reference?: string) {
  return parsePlan(normalized(text), data, { reference })
}

// Model proposals can express situations outside the local grammar. Compare
// only constraints that are explicit in the request, never the default preset.
export function safeRoutineMismatch(
  prompt: string,
  data: Dashboard,
  proposed: RoutineDraft,
  editing = false,
): string | undefined {
  const s = normalized(prompt)
  if (!editing && s.startsWith('修改定时流程')) return '请先选择要修改的定时任务。原任务未变，未创建新任务。'
  const cal = calendar(s)
  if (typeof cal === 'string') return cal
  if (cal.repeat && cal.repeat !== proposed.repeat) return mismatch
  const required = parsePlan(s, data, { checking: proposed, editing })
  if (typeof required === 'string') return required
  if (!required) return cal.date && onceDate(cal.date, 0, data) !== proposed.date ? mismatch : undefined
  if (required.date && (required.date !== proposed.date || proposed.repeat !== 'once')) return mismatch
  if (required.actions.length !== proposed.actions.length) return mismatch
}

const omit = new RegExp(removeStep.source + '|取消|先不|先别|不要|别|不需要|不(?=开|关|打开)')
const addition = new RegExp('^(?:' + addStep.source + ')(?:一(?:个)?(?:步骤|步|项))?[,;:]?')
const revise = /(?:改|换|调整?)(?:为|成|到|至)/
const replacePlan = /^(?:改|换|调整?)(?:为|成)/
const priorPlan =
  /^(?:请|帮我|麻烦)*(?:把|将)?(?:刚才|刚刚|之前|原来|上一个|上一条|这个|这条)的?(?:(?:定时)?(?:计划|流程|任务|方案|安排))?(?=改|换|调)/
const unclear = '请明确要修改的步骤，可以指定原来的设备、时间和开关。'
// Step numbers refer to the order on the current card, before any changes in this turn.
export function stepIndex(label: string, count: number) {
  if (label === '最后一步') return count - 1
  const raw = label.match(/^第(\d+|[一二三四五六七八九十]+)步$/)?.[1]
  if (!raw) return
  if (/^\d+$/.test(raw)) return Number(raw) - 1
  if (!/^(?:十?[一二三四五六七八九]|十)$/.test(raw)) return -1
  return (raw.startsWith('十') ? 10 : 0) + '一二三四五六七八九'.indexOf(raw.slice(-1))
}

export function refineRoutine(from: RoutineDraft, text: string, data: Dashboard): RoutineDraft | string {
  const request = normalized(text).replace(priorPlan, '')
  const manage = routineManagement(request)
  if (manage) return manage
  if (addition.test(request)) {
    const extra = parsePlan(request.replace(addition, ''), data, { base: from })
    if (!extra || typeof extra === 'string') return extra ?? '请说明追加步骤的时间、设备和开关。'
    if (extra.repeat !== from.repeat || extra.date !== from.date) return '追加的步骤需要与原任务使用相同的日期和周期。'
    const actions = [...from.actions, ...extra.actions].sort((a, b) => a.minute - b.minute)
    return validate(actions) ?? { ...draftOf(from), title: revisedTitle(from, actions, data.items), actions }
  }
  const cal = calendar(request)
  if (typeof cal === 'string') return cal
  // A sequence of newly stated steps is a plan, not a series of mutations
  // to the same old step. Reuse the planner with the prior scope and calendar.
  const body = cal.body.replace(replacePlan, '')
  if (
    clock.test(body) &&
    !omit.test(body) &&
    !revise.test(body) &&
    clauses(body).filter((part) => instruction(part).on !== undefined).length > 1
  )
    return parsePlan(request.replace(replacePlan, ''), data, { base: from }) ?? unclear
  const repeat = cal.repeat ?? from.repeat
  const displayed = from.actions.map((a) => ({ ...a }))
  let actions = [...displayed]
  let endOfDay = false
  for (const clause of cal.body.split(pause).filter(Boolean)) {
    const remove = omit.test(clause)
    const parts = remove ? [clause.replace(omit, ''), ''] : clause.split(revise)
    if (parts.length > 2) return unclear
    const [old, change] = parts.length === 1 ? ['', parts[0]] : parts
    const period = /到家|回家/.test(from.title) ? '下午' : undefined
    const oldTime = readTime(old, period)?.minute
    const updated = readTime(change, period)
    if (updated?.problem) return updated.problem
    const newTime = updated?.minute
    if (updated?.endOfDay && (repeat === 'weekdays' || repeat === 'weekends')) return endOfWeekday
    if (updated?.endOfDay) endOfDay = true
    if (
      [old, change].some((s) => (s.match(new RegExp(clock, 'g'))?.length ?? 0) > 1) ||
      Number.isNaN(oldTime) ||
      Number.isNaN(newTime)
    )
      return unclear
    const source = instruction(old)
    const update = instruction(change)
    const label = source.subject || update.subject
    const index = stepIndex(label, displayed.length)
    const step = index === undefined ? undefined : displayed[index]
    if (index !== undefined && !step) return unclear
    const inventory = data.items.filter((i) => (step ? step.itemId === i.id : actions.some((a) => a.itemId === i.id)))
    const device = step ? update.subject : label
    const selected = device ? targets(device, inventory) : undefined
    if (selected && !Array.isArray(selected)) return selected.message
    if (selected && source.subject && update.subject && source.subject !== update.subject) {
      const restated = targets(update.subject, selected)
      if (!Array.isArray(restated) || restated.length !== selected.length) return unclear
    }
    const scoped = !!step || !!selected || oldTime !== undefined || source.on !== undefined
    const matches = actions.filter(
      (a) =>
        (!step || a === step) &&
        (!selected || selected.some((i) => i.id === a.itemId)) &&
        (oldTime === undefined || a.minute === oldTime) &&
        (source.on === undefined || a.on === source.on),
    )
    if (!matches.length) return unclear
    if (remove) {
      if (!scoped) return unclear
      actions = actions.filter((a) => !matches.includes(a))
      if (!actions.length) return '已移除全部步骤，请拒绝这次草案。'
      continue
    }
    // A new global arrival time shifts the whole sequence. A named step moves
    // independently and must not collapse two runs of a device into one.
    const baseline = Math.max(...actions.map((a) => a.minute))
    if (scoped && newTime !== undefined && new Set(matches.map((a) => a.itemId)).size !== matches.length) return unclear
    for (const a of matches) {
      if (newTime !== undefined) a.minute = scoped ? newTime : a.minute + newTime - baseline
      if (update.on !== undefined) a.on = update.on
    }
  }
  const problem = validate(actions)
  if (problem) return problem
  actions.sort((a, b) => a.minute - b.minute)
  const date =
    repeat !== 'once'
      ? undefined
      : !cal.date && from.date
        ? from.date
        : onceDate(cal.date, actions[0].minute, data, endOfDay)
  const title = revisedTitle(from, actions, data.items)
  const result = { title, repeat, date, actions }
  if (JSON.stringify(result) === JSON.stringify(draftOf(from)))
    return '未识别修改。可以说“改成工作日”“改到下午六点”或“去掉开窗”。复杂调整请用全程 AI。'
  return result
}
