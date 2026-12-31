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
function numberWord(s: string) {
  const digits = '零一二三四五六七八九'
  s = s.replaceAll('两', '二')
  if (/^\d+$/.test(s)) return Number(s)
  if (s.length === 1 && digits.includes(s)) return digits.indexOf(s)
  if (/^[一二]?十[一二三四五六七八九]?$/.test(s)) {
    const [a, b] = s.split('十')
    return (a ? digits.indexOf(a) : 1) * 10 + (b ? digits.indexOf(b) : 0)
  }
  return NaN
}

export function schedule(text: string, data: Pick<Dashboard, 'now' | 'zone'>) {
  const now = new Date(data.now)
  const local = (d: Date) => {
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
  const raw = text.replace(/^(?:请)?(?:帮我|给我)?(?:设置(?:一个)?提醒|提醒我|提醒)[:：]?/, '')
  const delay = raw.match(/^([\d零一二两三四五六七八九十]{1,4})(分钟|小时)后(?:提醒我|提醒)?(.+)$/)
  if (delay) {
    const mins = numberWord(delay[1]) * (delay[2] === '小时' ? 60 : 1)
    if (!mins || mins > 10080) return
    return { ...local(new Date(now.getTime() + mins * 60000)), text: delay[3] }
  }
  const m = raw.match(
    /^(每天|每日|今晚|明早|明天|今天|后天|\d{4}-\d{2}-\d{2})?(早上|上午|中午|下午|晚上|凌晨)?([\d零一二三四五六七八九十两]{1,3})(?:[：:](\d\d)|[点时](半|\d{1,2}分?)?)(?:[，,]?提醒(?:我)?[，,:：]?)?(.+)$/,
  )
  if (!m || /^(提醒我|提醒)$/.test(m[6])) return
  let hour = numberWord(m[3])
  const minute = m[5] === '半' ? 30 : Number((m[4] || m[5] || '0').replace('分', ''))
  if (!Number.isInteger(hour) || hour > 23 || minute > 59 || (m[2] && hour > 12)) return
  if ((['晚上', '下午', '中午'].includes(m[2]) || m[1] === '今晚') && hour < 12) hour += 12
  if (hour === 12 && ['凌晨', '上午'].includes(m[2])) hour = 0
  const at = hour * 60 + minute
  if (['每天', '每日'].includes(m[1])) return { minute: at, text: m[6] }
  const today = local(now)
  const offset = m[1] === '后天' ? 2 : m[1] === '明天' || m[1] === '明早' || (!m[1] && at < today.minute) ? 1 : 0
  const date = m[1]?.includes('-')
    ? m[1]
    : new Date(Date.parse(today.date + 'T00:00:00Z') + offset * 86400000).toISOString().slice(0, 10)
  return { minute: at, text: m[6], date }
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
