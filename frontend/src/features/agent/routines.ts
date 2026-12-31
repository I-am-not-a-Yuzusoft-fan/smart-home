import { minuteText, onText, type Dashboard, type Routine, type RoutineDraft, type RoutineAction } from './client'
import { schedule } from './intent'

export const repeatLabel = { daily: '每天', weekdays: '工作日', weekends: '周末', once: '仅一次' }
export function describeRoutine(r: Routine) {
  return [
    r.title,
    repeatLabel[r.repeat],
    r.date,
    ...r.actions.map(
      (a, n) => minuteText(a.minute) + ' ' + onText(a.on) + (r.targets[n].room || '') + r.targets[n].name,
    ),
  ]
    .filter(Boolean)
    .join(' · ')
}
export function draftOf({ title, repeat, date, actions }: RoutineDraft): RoutineDraft {
  return { title, repeat, date, actions }
}
const light = ['lamp', 'ceiling_light', 'desk_lamp', 'light_strip', 'mijia_desk_lamp']
const clock =
  /((?:今晚|明早|下午|上午|早上|中午|凌晨|晚上)?[\d一二两三四五六七八九十零]{1,3}(?:[:：]\d\d|[点时](?:半|\d{1,2}分?)?))/
function timeOf(s: string, data: Dashboard, home: boolean) {
  const match = clock.exec(s.replace(/每?周一到周五/g, '工作日'))?.[1] || /(\d{1,2})(?=回家|到家)/.exec(s)?.[1]?.concat('点')
  if (!match) return
  const at = schedule(match + '执行', data)
  if (!at) return
  return home && at.minute < 720 && !/早|上午|凌晨/.test(s) ? at.minute + 720 : at.minute
}
const weeklyNotice = '暂不支持指定每周某一天执行。可选择工作日、周末、每天，或按日期仅执行一次。'
const unsupportedWeek = (s: string) => /每周(?!末)|(?:周|星期|礼拜)[一二三四五六日天1-7]/.test(s.replace(/每?周一到周五/g, ''))
function frequency(text: string): RoutineDraft['repeat'] | undefined {
  return /工作日|周一到周五/.test(text)
    ? 'weekdays'
    : /周末/.test(text)
      ? 'weekends'
      : /每天|每日/.test(text)
        ? 'daily'
        : /仅一次|明天|今天|明早|今晚|后天|\d{4}-\d{2}-\d{2}/.test(text)
          ? 'once'
          : undefined
}
const localOnceDate = (s: string, minute: number, data: Dashboard) => {
  const day =
    s.match(/\d{4}-\d{2}-\d{2}/)?.[0] ??
    (/后天/.test(s) ? '后天' : /明天|明早/.test(s) ? '明天' : /今天|今晚/.test(s) ? '今天' : '')
  const plan = schedule(day + minuteText(minute) + '执行', data)
  return plan && 'date' in plan ? plan.date : undefined
}
const isReminder = /提醒|记住|记得|记下|闹钟|叫我|通知我|喊我|建议我/
export const reminderOnly = (s: string) => isReminder.test(s) && !s.startsWith('修改定时流程')
const delay = /([\d一二两三四五六七八九十零]+(?:分钟|小时)后)/
export function wantsRoutine(text: string) {
  const s = text.normalize('NFKC').replace(/\s/g, '')
  return (
    !isReminder.test(s) &&
    (clock.test(s.replace(/(高|低|大|小|亮|暗|暖|冷|快|慢|强|弱|柔和)一点/g, '$1')) ||
      delay.test(s) ||
      /每天|每日|工作日|周末|流程|定时|自动|到家|回家|明天|今晚|今天|明早|后天|每周|星期|礼拜|周[一二三四五六日天1-7]/.test(s)) &&
    /回家|到家|离家|出门|开|关|启动|流程|调|亮度|温度|风速/.test(s)
  )
}
export function localRoutine(s: string, data: Dashboard): RoutineDraft | string | undefined {
  s = s.normalize('NFKC').replace(/\s/g, '')
  if (!wantsRoutine(s)) return
  if (unsupportedWeek(s)) return weeklyNotice
  if (/不要|取消|暂停|别|假设|如何|怎么|是否|[?？]/.test(s))
    return '如需修改或暂停，请打开「定时任务」。未发布任何操作。'
  const home = /回家|到家/.test(s),
    away = /离家|出门/.test(s)
  if (/亮度|调节|调低|调高|调到|调成|风速|温度|色温|音量|%/.test(s))
    return '定时任务目前支持开关与窗帘全开全关。请改为指定开关，或设置提醒。'
  const after = delay.exec(s)
  const relative = after && schedule(after[1] + '执行', data)
  if (after && (!relative || frequency(s) || !('date' in relative)))
    return '请指定一个有效的延迟时间，或直接填写执行日期和时刻。'
  const parsed = relative?.minute ?? timeOf(s, data, home)
  if (parsed === undefined && (clock.test(s) || /\d+回家/.test(s))) return '请补充有效时间，例如下午五点。'
  const at = parsed ?? (home ? 1020 : away ? 480 : undefined)
  if (at === undefined || at >= 1440) return '请补充生效时间，例如“每天 9:00 关灯”。'
  const repeat = relative ? 'once' : (frequency(s) ?? (home || away ? 'daily' : 'once'))
  const desired = !away && !/关灯|关闭|关掉/.test(s)
  const eligible = data.items.filter((i) => i.schedulable)
  let actions: RoutineAction[] = []
  const named = eligible.filter((i) => s.includes(i.name) && !!i.name)
  const choose = (key: string) =>
    eligible.find((i) => i.typeKey === key && i.room === '客厅') ?? eligible.find((i) => i.typeKey === key)
  const lights = eligible.filter((i) => light.includes(i.typeKey))
  const preferred =
    lights.find((i) => i.room === '客厅' && i.typeKey === 'ceiling_light') ??
    lights.find((i) => i.room === '客厅') ??
    lights[0]
  const explicit = /灯|窗|加湿|风扇|净化/.test(s)
  for (const i of eligible) {
    const lamp = light.includes(i.typeKey)
    const clause = s
      .split(/[，,、。；;然后再]/)
      .find(
        (part) =>
          part.includes(i.name) ||
          (lamp && part.includes('灯')) ||
          part.includes(i.typeName) ||
          (i.typeKey === 'smart_window' && part.includes('窗') && !part.includes('窗帘')),
      )
    const on = clause && /关|停/.test(clause) ? false : clause && /开|启动/.test(clause) ? true : desired
    const defaultHome = (home || away) && !explicit
    const selected =
      (lamp && (/灯/.test(s) || defaultHome) && (!home || /所有|全部/.test(s) || preferred === i)) ||
      (i === choose('smart_window') && (/窗(?!帘)/.test(s) || defaultHome)) ||
      (i === choose('humidifier') && (/加湿/.test(s) || defaultHome)) ||
      (i === choose('curtain') && /窗帘/.test(s)) ||
      (i === choose('fan') && /风扇|落地扇/.test(s)) ||
      (i === choose('purifier') && /净化/.test(s))
    if (!named.includes(i) && !selected) continue
    if (named.length && !home && !away && !named.includes(i) && !/[、，,]/.test(s)) continue
    if (i.room && !s.includes(i.room) && eligible.some((n) => n.room && s.includes(n.room)) && !named.includes(i))
      continue
    const minute = !relative && home && on && i.typeKey === 'humidifier' && at >= 5 ? at - 5 : at
    actions.push({ itemId: i.id, minute, on })
  }
  if (!actions.length)
    return '没有匹配的可定时设备。普通窗户需要电动推窗器，米家台灯需先绑定和授权，门锁和插座只支持显式控制。'
  if (actions.length > 12) return '目标超过 12 件，请按房间拆分流程。'
  actions = actions.sort((a, b) => a.minute - b.minute)
  return {
    title: home ? '回家流程' : away ? '离家流程' : s.replace(/^(帮我|请)/, '').slice(0, 36),
    repeat,
    date: relative && 'date' in relative ? relative.date : repeat === 'once' ? localOnceDate(s, at, data) : undefined,
    actions,
  }
}
export function refineRoutine(from: RoutineDraft, text: string, data: Dashboard): RoutineDraft | string {
  const s = text.normalize('NFKC').replace(/\s/g, '')
  if (unsupportedWeek(s)) return weeklyNotice
  const at = timeOf(s, data, /到家|回家/.test(from.title))
  const next = frequency(s)
  const omit = /取消|去掉|删除|先不|不要|别|不打开|不开|不需要/.test(s)
  const matches = from.actions.filter((a) => {
    const i = data.items.find((i) => i.id === a.itemId)
    return (
      i &&
      (s.includes(i.name) ||
        s.includes(i.typeName) ||
        (s.includes('窗') && i.typeKey === 'smart_window') ||
        (s.includes('灯') && light.includes(i.typeKey)))
    )
  })
  if (omit && !matches.length) return '待移除的设备不明确，请按名称指定。'
  const actions = from.actions.filter((a) => !omit || !matches.includes(a)).map((a) => ({ ...a }))
  if (!actions.length) return '已移除全部步骤，请拒绝这次草案。'
  const baseline = Math.max(...actions.map((a) => a.minute))
  if (at !== undefined)
    for (const a of actions) {
      if (!omit && matches.length) {
        if (matches.some((m) => m.itemId === a.itemId)) a.minute = at
      } else a.minute += at - baseline
    }
  if (!omit && /改为关闭|改成关闭|改成关灯|改为开启|改成开启|改成开灯/.test(s)) {
    for (const a of actions) if (!matches.length || matches.some((m) => m.itemId === a.itemId)) a.on = /开/.test(s)
  }
  const repeat = next ?? from.repeat
  const result = {
    ...draftOf(from),
    repeat,
    date: repeat === 'once' ? localOnceDate(s, at ?? baseline, data) : undefined,
    actions: actions.sort((a, b) => a.minute - b.minute),
  }
  if (actions.some((a) => a.minute < 0 || a.minute > 1439)) return '调整后跨越午夜，请拆成两个任务。'
  if (JSON.stringify(result) === JSON.stringify(draftOf(from)))
    return '未识别修改。可以说“改成工作日”“改到下午六点”或“去掉开窗”。复杂调整请用全程 AI。'
  return result
}
