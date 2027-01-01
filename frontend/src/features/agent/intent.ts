import { type AgentItem, type Dashboard, type JournalChange, itemName, onText, minuteText } from './client.ts'
import { matchesInventory } from './inventory.ts'

export type ToolIntent =
  | { kind: 'attach' }
  | { kind: 'say'; text: string }
  | { kind: 'view'; view: 'trace' | 'memory' | 'reminders' | 'entries' }
  | { kind: 'note'; item: AgentItem; note: string }
  | { kind: 'add'; change: Extract<JournalChange, { op: 'add' }> }
  | ({ kind: 'switch'; item: AgentItem } & import('./client.ts').DeviceSetting)
  | { kind: 'inspect'; item: AgentItem }

const say = (text: string): ToolIntent => ({ kind: 'say', text })
const view = (tab: Extract<ToolIntent, { kind: 'view' }>['view']): ToolIntent => ({ kind: 'view', view: tab })
const denied = (name: string) => say('请在聊天窗口的「工具权限」中开启「' + name + '」。')
export function numberWord(s: string): number {
  const digits = '零一二三四五六七八九'
  s = s.replaceAll('两', '二').replace(/^零(?=[一二三四五六七八九]$)/, '')
  if (/^\d+$/.test(s)) return Number(s)
  if (s.length === 1 && digits.includes(s)) return digits.indexOf(s)
  const hundred = s.match(
    /^([一二三四五六七八九])百(零[一二三四五六七八九]|[一二三四五六七八九]十[一二三四五六七八九]?)?$/,
  )
  if (hundred) return digits.indexOf(hundred[1]) * 100 + numberWord(hundred[2] ?? '0')
  if (/^[一二三四五六七八九]?十[一二三四五六七八九]?$/.test(s)) {
    const [a, b] = s.split('十')
    return (a ? digits.indexOf(a) : 1) * 10 + (b ? digits.indexOf(b) : 0)
  }
  return NaN
}

export function homeTime(data: Pick<Dashboard, 'now' | 'zone'>, d = new Date(data.now)) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: data.zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(d)
  const f = (k: string) => parts.find((p) => p.type === k)!.value
  return { date: [f('year'), f('month'), f('day')].join('-'), minute: +f('hour') * 60 + +f('minute') }
}

// Extract a whole duration before looking for a time of day. The last ten
// minutes of “一小时十分钟后” must never become a separate ten-minute timer.
const amount = '[0-9零一二两三四五六七八九十百千万]+'
const duration = new RegExp(
  '(?:(' + amount + ')个?(半)?小时(?:(' + amount + ')分钟?)?|半个?小时|(' + amount + ')分钟?)',
)
export const delay = new RegExp('(?:再?过|等)?' + duration.source + '(?:之|以)?后|再?过' + duration.source)
// Consume the complete clock token before converting it. Bare Chinese
// tens (“七点十五”) are minutes, but “七点一楼” must keep the floor number.
const clockMinute =
  '半|' + amount + '[分刻]|[一二两三四五六七八九]?十[一二两三四五六七八九]?|零[一二三四五六七八九]|[0-9]+'
export type ClockPeriod = '凌晨' | '上午' | '中午' | '下午' | '晚上'
// Consume the period with the clock. A name like "晚间灯" outside a
// clock expression must remain part of the device name.
const clockPeriods: Record<string, ClockPeriod> = {
  凌晨: '凌晨',
  上午: '上午',
  早上: '上午',
  早晨: '上午',
  清晨: '上午',
  早: '上午',
  中午: '中午',
  正午: '中午',
  下午: '下午',
  午后: '下午',
  晚上: '晚上',
  傍晚: '晚上',
  晚间: '晚上',
  夜间: '晚上',
  夜里: '晚上',
  晚: '晚上',
}
export const clock = new RegExp(
  '(?:(' +
    Object.keys(clockPeriods).join('|') +
    ')的?)?(' +
    amount +
    ')(?::([0-9]+)分?|[点时](?:过)?(' +
    clockMinute +
    ')?钟?整?)',
)

export function afterDelay(token: string, data: Pick<Dashboard, 'now' | 'zone'>) {
  const match = token.match(duration)
  if (!match) return
  const hours = numberWord(match[1] ?? '0')
  const minutes = numberWord(match[3] ?? match[4] ?? '0')
  if ((match[2] && match[3]) || (match[3] && minutes >= 60)) return
  const total = hours * 60 + minutes + (token.includes('半') ? 30 : 0)
  if (total > 0 && total <= 10080) return homeTime(data, new Date(Date.parse(data.now) + total * 60000))
}

export function clockReading(
  match: RegExpMatchArray,
  previous?: ClockPeriod,
): { minute: number; endOfDay: boolean; period?: ClockPeriod } | { problem: string } {
  const [, marker, hourWord, colonMinute, minuteWord] = match
  let hour = numberWord(hourWord)
  const raw = colonMinute || minuteWord || '0'
  let minute = raw === '半' ? 30 : numberWord(raw.replace(/[分刻]$/, ''))
  if (raw.endsWith('刻')) minute *= 15
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour > 23 || minute > 59 || colonMinute?.length > 2)
    return { problem: '请说明有效的小时和分钟。' }
  // A following spoken hour can inherit a period. A 24-hour clock, an
  // explicit new marker or a zero hour starts a fresh reference.
  const inherited =
    !colonMinute && hour > 0 && hour <= 12 && previous !== '上午' && previous !== '凌晨' ? previous : undefined
  const period = marker ? clockPeriods[marker] : inherited
  const conflict = { problem: '时段与小时不符，请用 24 小时制说明执行时间。' }
  if (period === '上午' && hour === 12) return { problem: '请说明是中午十二点，还是凌晨零点。' }
  const endOfDay = period === '晚上' && (hour === 12 || hour === 0)
  if (period === '中午') {
    // Noon spans both sides of twelve. 中午十一点半 is 11:30.
    if (hour === 1 || hour === 2) hour += 12
    if (hour < 11 || hour > 14) return conflict
  } else if (period === '晚上') {
    if (endOfDay) hour = 0
    else {
      if (hour < 12) hour += 12
      if (hour < 17) return conflict
    }
  } else if (period === '下午') {
    if (hour > 18) return conflict
    if (hour < 12) hour += 12
  } else if (period) {
    if (hour > 12) return conflict
    if (period === '凌晨' && hour === 12) hour = 0
  }
  return { minute: hour * 60 + minute, endOfDay, period }
}

// Mirror absoluteReference on the server for a single, spoken, one-off
// clock. Explicit periods, 24-hour notation and future dates stay literal.
export function spokenMinute(
  match: RegExpMatchArray,
  minute: number,
  date: string | undefined,
  data: Pick<Dashboard, 'now' | 'zone'>,
) {
  if (match[1] || match[3] || /^[0零]/.test(match[2]) || minute < 60 || minute >= 720 || (date && date !== '今天'))
    return minute
  const now = homeTime(data).minute
  return now >= 720 && minute + 720 > now ? minute + 720 : minute
}

// Calendar arithmetic is separate from elapsed minutes. Only an omitted
// date may roll forward when the time of day has already passed.
export function onceDate(
  date: string | undefined,
  minute: number,
  data: Pick<Dashboard, 'now' | 'zone'>,
  endOfDay = false,
) {
  const today = homeTime(data)
  const base = date?.includes('-') ? date : today.date
  const d = new Date(base + 'T00:00:00Z')
  if (!Number.isFinite(d.getTime()) || d.toISOString().slice(0, 10) !== base) return
  const offset = date === '后天' ? 2 : date === '明天' || (!date && minute < today.minute) ? 1 : 0
  d.setUTCDate(d.getUTCDate() + offset + (date && endOfDay ? 1 : 0))
  return d.toISOString().slice(0, 10)
}

export function expired(date: string, minute: number, data: Pick<Dashboard, 'now' | 'zone'>) {
  const now = homeTime(data)
  return date < now.date || (date === now.date && minute <= now.minute)
}

export function schedule(text: string, data: Pick<Dashboard, 'now' | 'zone'>) {
  const raw = text.normalize('NFKC').replace(/^(?:请)?(?:帮我|给我)?(?:设置(?:一个)?提醒|提醒我|提醒):?/, '')
  const later = raw.match(delay)
  if (later?.index === 0) {
    const at = afterDelay(later[0], data)
    const message = raw.slice(later[0].length).replace(/^,?提醒我?,?/, '')
    if (!at || !message) return
    return { ...at, text: message }
  }
  const body = raw.replace(/^今晚/, '今天晚上').replace(/^明早/, '明天早上').replace(/^明晚/, '明天晚上')
  const day = body.match(/^(每天|每日|明天|今天|后天|\d{4}-\d{2}-\d{2})/)?.[0]
  const rest = body.slice(day?.length ?? 0)
  const m = rest.match(clock)
  if (m?.index !== 0) return
  const message = rest.slice(m[0].length).replace(/^,?提醒我?[,:]?/, '')
  const at = clockReading(m)
  if ('problem' in at || !message) return
  if (day === '每天' || day === '每日') return { minute: at.minute, text: message }
  const date = onceDate(day, at.minute, data, at.endOfDay)
  if (!date || expired(date, at.minute, data)) return
  return { minute: at.minute, text: message, date }
}

function exact(items: AgentItem[], s: string) {
  const normal = (v: string) => v.replace(/[\s·的]/gu, '')
  return items.filter((i) =>
    [i.name, i.room + i.name, i.typeName, i.room + i.typeName].some((v) => normal(v) === normal(s)),
  )
}
export function interpret(mode: 'agent' | 'dot', raw: string, data: Dashboard): ToolIntent {
  const t = data.tools
  if (!t.enabled) return denied('启用本地导入和个人工具')
  const dot = mode === 'dot'
  if (dot && !t.dot) return denied('启用 Dot')
  const s = raw
    .trim()
    .replace(/\s+/g, '')
    .replace(/^(?:请|帮我|麻烦|请帮我)+/, '')
    .replace(/[。！!]$/, '')
  if (!dot && /导入|户型图|描图|识图|画户型|校准|修复|摆放|识别.*家具|智能布置/.test(s)) {
    if (!t.trace) return denied('识图建户')
    return /精细描图|手动校准|两点校准/.test(s) ? view('trace') : { kind: 'attach' }
  }
  if (dot) {
    if (
      /^(?:看看|列出|查看|显示|我的|今天的|今天)?(?:今日提醒|提醒|有哪些提醒|提醒列表|定时提醒|我的提醒)[？?]?$/.test(s)
    )
      return t.reminders ? view('reminders') : denied('每日提醒')
    if (/^(?:查看|我的|显示|列出)?(?:记忆|笔记|便签|记住了什么|私人记忆|我的记忆)[？?]?$/.test(s))
      return t.memory ? view('entries') : denied('私人记忆')
    if (/提醒/.test(s)) {
      if (!t.reminders) return denied('每日提醒')
      const parsed = schedule(s, data)
      if (!parsed) return say('请说明时间与事项，例如“明早八点提醒我开窗”或“每天 21:30 提醒我关灯”。')
      return { kind: 'add', change: { op: 'add', ...parsed } }
    }
    const note = raw.trim().match(/^(?:请)?(?:帮我)?(?:记住|记下|记录|备忘)[:：，,\s]*(.+)$/)
    if (note) {
      if (!t.memory) return denied('私人记忆')
      const pair = note[1].match(/^(.{1,48}?)[：:]\s*(.+)$/)
      if (pair) {
        const device = exact(data.items, pair[1])
        if (device.length === 1) return { kind: 'note', item: device[0], note: pair[2] }
        if (device.length > 1) return say('找到多个同名物品，请补充房间和完整物品名称。')
      }
      return { kind: 'add', change: { op: 'add', minute: null, text: note[1] } }
    }
    const cmd =
      s.match(/^(?:只)?(打开|关闭|开启|关掉|开|关)(.+)$/) ??
      s.replace(/^把(.+?)(打开|关闭|开启|关掉)$/, '$2$1').match(/^(打开|关闭|开启|关掉)(.+)$/)
    if (cmd) {
      if (!t.control) return denied('Dot 设备控制')
      const hits = exact(data.items, cmd[2])
      if (hits.length !== 1) return say('需要唯一的房间和设备名称。请在物品清单中核对，当前没有执行任何操作。')
      const i = hits[0]
      if (i.typeKey === 'mijia_desk_lamp' && !t.physical) return denied('Dot 米家真机控制')
      const on = cmd[1].includes('开') && !cmd[1].includes('关')
      if (['smart_window', 'curtain'].includes(i.typeKey))
        return { kind: 'switch', item: i, capability: 'position', value: on ? 100 : 0 }
      if (
        ![
          'lamp',
          'ceiling_light',
          'desk_lamp',
          'light_strip',
          'purifier',
          'fan',
          'mijia_desk_lamp',
          'humidifier',
          'smart_tv',
          'ac',
        ].includes(i.typeKey)
      )
        return say('这件物品不支持 Dot 开关控制。')
      return { kind: 'switch', item: i, on }
    }
  }
  if (!t.inventory) return denied('读取物品与状态')
  if (/^(?:查询|查看|打开|列出|显示)?(?:全部|我的|所有)?(?:物品|物品清单|设备|家具|物品记忆|设备清单)$/.test(s))
    return view('memory')
  if (/习惯|建议/.test(s)) {
    if (!t.learn) return denied('从我的操作学习')
    return say(
      data.items
        .filter((i) => i.habit)
        .map((i) => itemName(i) + ' · ' + minuteText(i.habit!.minute) + ' ' + i.habit!.text)
        .join('\n') || '还没有足够的记录。授权后至少 3 天相似的手动操作才会形成建议。',
    )
  }
  const direct = exact(
    data.items,
    s
      .replace(/^(?:查看|检查|查询|看看|显示)/, '')
      .replace(/(?:的)?(?:状态|位置|在哪|在哪里|备注|记忆|过去半小时开了几次)[？?]?$/, ''),
  )
  const hits = direct.length ? direct : data.items.filter((i) => matchesInventory(i, s))
  if (hits.length === 1) {
    const item = hits[0]
    if (/几次|频率|温度|记录|湿度|亮度|检查/.test(s)) return { kind: 'inspect', item }
    return say(
      itemName(item) +
        ' · ' +
        (item.on !== null ? onText(item.on) : item.typeName) +
        ' · (' +
        item.x +
        ', ' +
        item.y +
        ') 厘米' +
        (item.memo.note ? '\n备注 · ' + item.memo.note : ''),
    )
  }
  if (hits.length > 1) return say('请补充名称或房间。匹配到\n' + hits.slice(0, 10).map(itemName).join('\n'))
  return say(
    dot
      ? '可尝试“记住 备用钥匙在玄关”“每天 21:00 提醒我关灯”或“打开客厅主灯”。'
      : '请附上户型图或 JSON，并写明实际总宽。也可以问“沙发在哪里”。',
  )
}
