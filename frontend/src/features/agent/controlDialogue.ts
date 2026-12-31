import type { ButlerParseResult, Capability } from '../../api/client'
import { useLiveStore, type LiveState } from '../../store/liveState'
import { mijiaReady } from '../device/binding'
import { MIJIA_LAMP } from '../device/mijiaIdentity'
import type { AssistantScope } from './AgentProvider'
import { controlReading, type CanvasEdit } from './editorActions'
import { compact, editInstruction, matchingItems, named } from './movement'
import { inNamedRoom, sourceLamps, surfaceSubject, type Scene } from './sceneReferences'
import { withdrawnRequest } from './spokenTurn'
import { hasRoutineTime, wantsRoutine } from './routines'
import { canContinueControl, type WorkFocus } from './workMemory'

type Mode = 'read' | 'on' | 'off' | 'half' | 'halve'
type Intent = { mode: Mode; key: 'on' | 'brightness'; source: string }
type ControlRequest = Intent & { itemId: string; index: number; label: string; cap: Capability; unpaired: boolean }
type Notice = { notice: string; historyText?: string }
type Resolution = (Notice & { question?: ControlQuestion }) | { edit: CanvasEdit; prompt: string; itemId: string }

// A clarification is an in-memory question about one observed state. It
// cannot execute a command, survive a reload or approve an EditorReview.
export type ControlQuestion = {
  kind: 'control'
  resume: (text: string, session: string, scene: Scene, focus?: WorkFocus) => Resolution | undefined
}

const modeText = /^(?:请你|请|帮我|给我|麻烦|现在|马上|就|那就|把|将|再|嗯|然后)+/
const suffix = /(?:吧|啊|呀|一下|一下子|好了|就行|了|。|！|!)+$/
const absoluteHalf =
  /(?:(?:调(?:整)?[到至成为]|设置?[为成到]|改[为成]|降到|开到)(?:最大(?:值|亮度)?的?|亮度)?|亮度为?)一半(?:亮度)?$|^一半亮度$/
const relativeHalf =
  /(?:(?:调(?:整)?[到至成为]|设置?[为成到]|改[为成]|降到)?(?:当前|原来|现在|现有|原先)(?:的?亮度|值)?的?一半|减半|(?:减|降|低|暗)(?:少|低)?一半)$/
const switchOn = ['打开', '开启', '开机', '启动', '点亮', '开']
const actions = [...switchOn, '关闭', '关掉', '关机', '熄灭', '关']
const assent = /^(?:对|好|是|可以|确认|同意|没错|嗯|就这样|就这么做|确定|执行)(?:的|啊|吧|了)?$/
const notNow =
  /以后|再说|等会|一会儿|到时候|晚点|如果|假如|稍后|提醒|通知|不必|无需|不需要|先不|不想|不要|不许|禁止|不用|暂不|没让|取消|算了|别动|请勿|不(?:开|关|打|调|启|再)|不允许/
const discussion =
  /怎么|如何|为什么|哪(?:台|一台|个|一个|盏|一盏|种)|还是|要不要|或者|能否|能不能|教我|你说|解释|举例|示范/

// Both the locally resolved path and a generic model proposal must pass the
// same time/intent check. Even an unsupported delay cannot become “now”.
function nonImmediate(text: string) {
  return hasRoutineTime(text) || wantsRoutine(text) || notNow.test(compact(text))
}

export function lacksControlInstruction(text: string) {
  const s = compact(text)
  return (
    !editInstruction(text) ||
    withdrawnRequest(text) ||
    nonImmediate(text) ||
    discussion.test(s) ||
    assent.test(s) ||
    /多少|什么状态|有没有|开没开|关没关|启没启|是不是|是否|还没|没有|开着[呢吗]?$|关着[呢吗]?$/.test(s)
  )
}
const pronoun = /^(?:它|他|她|这个|那个|这台|那台|这盏|那盏|这件|那件|刚才的|刚刚的)?(?:设备|物品)?$/

// Recognize only the current user's simple power/brightness turns. Do not
// mine the conversation or assistant prose for an operation or a number.
function parseIntent(raw: string): Intent | undefined {
  const s = compact(raw).replace(modeText, '').replace(suffix, '')
  if (nonImmediate(raw) || discussion.test(s) || /历史|昨天|最近|上次|上周|平均|以前|前天/.test(s)) return
  const brightness = s.includes('亮度')
  if (/(?:多少|几成|什么状态|吗|没有|没开|是不是|开没开|关没关|是否|\?)/.test(s)) {
    if (brightness || /开|关/.test(s)) return { mode: 'read', key: brightness ? 'brightness' : 'on', source: s }
    return
  }
  if (lacksControlInstruction(raw) || /然后|顺便|并且|再把|所有|全屋/.test(s)) return
  const relative = relativeHalf.test(s)
  if (relative || absoluteHalf.test(s)) {
    if (/音量|色温|开度|窗帘|风速|温度/.test(s)) return
    const source = s.replace(relative ? relativeHalf : absoluteHalf, '').replace(/(?:的?亮度|的)$/, '')
    return { mode: relative ? 'halve' : 'half', key: 'brightness', source }
  }
  if (/开关|调到|亮度|温度|风速|音量|窗帘|绑定|无法|故障|谁|为什么/.test(s)) return
  const verb = actions.find((v) => s.startsWith(v) || s.endsWith(v))
  if (!verb) return
  const source = s.startsWith(verb) ? s.slice(verb.length) : s.slice(0, -verb.length)
  if (actions.some((v) => v.length > 1 && source.includes(v))) return
  return { mode: switchOn.includes(verb) ? 'on' : 'off', key: 'on', source }
}

function resolveTarget(scene: Scene, source: string, previous?: WorkFocus, reading = false) {
  // A noun compound such as "写字台台灯" describes the support, not the
  // table itself. The support graph also handles rotated and renamed desks.
  const location = source.replace(
    /(书桌|写字台|办公桌|茶几)的?(?=(?:普通|米家|智能|小米|homekit)?(?:台灯|桌灯))/,
    '$1上的',
  )
  const supported = surfaceSubject(scene, location)
  if (supported) return supported.matches
  const lamps = sourceLamps(scene, source)
  if (lamps) return lamps
  const matches = matchingItems(source, scene.items)
  if (matches.length) return inNamedRoom(scene, source, matches)
  if (/选中|点选/.test(source)) return scene.items.filter((i) => i.id === scene.selectedId)
  const implicit = reading
    ? source.replace(
        /还|目前|现在|已经|到底|多少|什么状态|是不是|是否|没有|开着|关着|开启|打开|关闭|亮度|的|了|吗|没|开|关|是|\?/g,
        '',
      )
    : source
  if (!pronoun.test(implicit)) return
  if (!canContinueControl(previous)) return []
  if (scene.selectedId && scene.selectedId !== previous.selection && scene.selectedId !== previous.id)
    return { notice: '当前选中的设备和上次提到的对象不同，请说出房间和设备名称。' }
  return scene.items.filter((i) => i.id === previous.id)
}

function singleTarget(targets: ReturnType<typeof resolveTarget>) {
  if (!targets || 'notice' in targets) return targets
  if (targets.length === 1) return targets[0]
  return {
    notice: targets.length
      ? '有多台符合描述的设备，请告诉我房间和设备名称。'
      : '还没确定是哪台设备，请说出房间和设备名称。',
  }
}

export function deviceRequest(
  scope: AssistantScope,
  scene: Scene,
  text: string,
  previous?: WorkFocus,
): ControlRequest | (Notice & { askModel?: boolean }) | undefined {
  const intent = parseIntent(text)
  if (!intent) return
  const target = singleTarget(resolveTarget(scene, intent.source, previous, intent.mode === 'read'))
  if (!target) return { notice: '未找到你说的设备。请核对房间和设备名。', askModel: true }
  if ('notice' in target) return target
  const index = scene.items.findIndex((item) => item.id === target.id) + 1
  const item = scope.items[index - 1]
  if (!item || item.kind !== 'device' || ['smart_lock', 'smart_plug'].includes(item.typeKey))
    return { notice: '这件物品不支持该项助手操作，请核对设备名称。' }
  const cap = scope.types.find((type) => type.key === item.typeKey)?.capabilities?.find((c) => c.key === intent.key)
  if (!cap || (!cap.writable && intent.mode !== 'read'))
    return { notice: '「' + item.name + '」没有相应的可用功能，未操作设备。' }
  if (intent.key === 'brightness' && (cap.type !== 'number' || cap.unit !== '%' || cap.max !== 100)) return
  if (intent.key === 'on' && cap.type !== 'bool') return
  const label = [target.room, target.name].filter(Boolean).join(' · ')
  return { ...intent, itemId: item.id, index, label, cap, unpaired: item.typeKey === MIJIA_LAMP && !mijiaReady(item) }
}

const mismatch = '模型建议的设备或操作与本次要求不符，未执行。请核对设备名称和目标值。'
const stale = '设备状态或会话已变化，未执行。请重新说明要调整的设备。'
const noReading = '当前没有可靠的设备读数，未执行。请同步设备状态后再试。'

// For other settings the server interprets capability and value. Only check
// the proposed item against a known name or an unambiguous short continuation.
const settingAction =
  /(?:的?(?:亮度|色温|温度|音量|风速|开度|开合度))?(?:稍微|再)?(?:调[整高低亮暗]?|设(?:置)?|改|变|开|拉|升|降|提高|降低)?(?:到|成|为|至)?$/
const numericSetting = /(?:百分之)?[\d零一二两三四五六七八九十百点.]+(?:%|度|档|成|k)?$/
const relativeSetting = /(?:最|更)?[亮暗高低大小暖冷快慢强弱](?:一点[点儿]?|点|一些|些)?$/
export function modelControlTarget(scene: Scene, text: string, edit: CanvasEdit, previous?: WorkFocus) {
  const s = compact(text).replace(modeText, '').replace(suffix, '')
  // Let the model choose a sensible increment, but never a new target.
  // Strip “亮一点” before numbers so “一点” is not mistaken for a level.
  const action = s.replace(relativeSetting.test(s) ? relativeSetting : numericSetting, '')
  const source = action.replace(settingAction, '')
  const targets =
    resolveTarget(scene, s, previous) ??
    (action !== s && pronoun.test(source) ? resolveTarget(scene, source, previous) : undefined)
  const target = singleTarget(targets)
  if (!target || 'notice' in target) return target
  return target.id === scene.items[(edit.item ?? 0) - 1]?.id ? { id: target.id } : { notice: mismatch }
}

function proposal(request: ControlRequest, value: boolean | number): CanvasEdit {
  return { op: 'control', item: request.index, capability: request.key, value }
}

function question(
  req: ControlRequest,
  before: LiveState,
  target: number,
  prompt: string,
  selection: string | undefined,
  session: string,
  current: () => boolean,
): ControlQuestion {
  const until = Date.now() + 60000
  let consumed = false
  return {
    kind: 'control',
    resume(text, now, liveScene, focus) {
      const done = consumed
      consumed = true
      const s = compact(text)
      if (/^(?:不|不要|保持|算了|不用|取消|保持原样|原样)(?:吧|了)?$/.test(s) || s === before.value + '%')
        return { notice: '未执行亮度调整。' }
      const amount = s.replace(/^就/, '') === target + '%'
      const half = /^(?:减半|当前的一半)$/.test(s) && target === Number(before.value) / 2
      if (!assent.test(s) && !amount && !half) return
      const live = useLiveStore.getState()
      const state = live.states[req.itemId + ':' + req.key]
      if (
        done ||
        now !== session ||
        Date.now() > until ||
        !current() ||
        !canContinueControl(focus) ||
        focus.id !== req.itemId ||
        liveScene.selectedId !== selection ||
        liveScene.items[req.index - 1]?.id !== req.itemId ||
        !live.connected ||
        state?.source === 'timeout' ||
        state?.ts !== before.ts ||
        state.value !== before.value
      )
        return { notice: stale }
      return { edit: proposal(req, target), prompt, itemId: req.itemId }
    },
  }
}

// A model can supply an interpretation, never approval. The only result
// carrying a device operation still goes through editorSession's review.
export async function resolveDeviceTurn(
  req: ControlRequest,
  scene: Scene,
  text: string,
  session: string,
  active: () => boolean,
  signal: AbortSignal,
  answer?: ButlerParseResult,
): Promise<Resolution> {
  const edit = answer?.edit
  if (
    answer &&
    (answer.status !== 'answer' ||
      answer.actions?.length ||
      answer.confirmationToken ||
      (edit && (edit.op !== 'control' || edit.item !== req.index || edit.capability !== req.key)) ||
      (answer.subject && answer.subject !== req.index))
  )
    return { notice: mismatch }
  if (!edit && answer) {
    const reply = compact(answer.reply)
    const target = scene.items[req.index - 1]
    if (
      !target ||
      !inNamedRoom(scene, reply, [target]).length ||
      named(reply, scene.items).some((i) => i.id !== req.itemId && i.typeKey !== 'desk' && i.typeKey !== 'table')
    )
      return { notice: mismatch }
    // A subject-only response is a clarification, even when its index is correct.
    if (answer.subject) return { notice: answer.reply }
  }
  if (!useLiveStore.getState().connected) return { notice: noReading }
  const before = await controlReading(req.itemId, req.key, () => {
    signal.throwIfAborted()
    if (!active()) throw Error(stale)
  })
  if (!active()) return { notice: stale }
  if (
    !useLiveStore.getState().connected ||
    !before?.ts ||
    before.source === 'timeout' ||
    before.itemId !== req.itemId ||
    before.capabilityKey !== req.key ||
    (req.key === 'on' ? typeof before.value !== 'boolean' : !Number.isFinite(before.value))
  )
    return { notice: noReading }
  const now = before.value
  const label = '设备读数 · ' + req.label
  const historyText =
    '已核对' + req.label + (req.key === 'on' ? '的开关状态' : '的亮度') + '。未执行新操作，具体读数请重新查询。'
  if (req.mode === 'read') {
    const state = now ? '已开启' : '已关闭'
    return { historyText, notice: label + (req.key === 'on' ? '，当前' + state + '。' : '，当前亮度为 ' + now + '%。') }
  }

  // Brightness is expressed as a percentage. Half-scale is 50%, while
  // halving a live value depends on the observation that is being approved.
  const value = req.mode === 'half' ? 50 : req.mode === 'halve' ? Number(now) / 2 : req.mode === 'on'
  if (typeof value === 'boolean') {
    if (edit && edit.value !== value) return { notice: mismatch }
    if (value === now) return { historyText, notice: label + (value ? '，已经开启。' : '，已经关闭。') }
  } else {
    const clarify = req.mode === 'half' && !req.source && now === value
    const target = clarify ? value / 2 : value
    const { min = 0, step } = req.cap
    if (target < min || target > 100 || (step && !Number.isInteger((target - min) / step)))
      return {
        historyText,
        notice: label + '，当前亮度为 ' + now + '%。设备无法精确调整到 ' + target + '%，请指定可用的亮度。',
      }
    if (clarify) {
      return {
        historyText: historyText + '用户尚需确认调节目标。',
        notice: label + '，当前亮度已经是 ' + now + '%。你是想把当前亮度减半到 ' + target + '% 吗？',
        question: question(req, before, target, '把当前亮度减半', scene.selectedId, session, active),
      }
    }
    if (value === now) return { historyText, notice: label + '，当前亮度已经是 ' + now + '%，未重复调整。' }
    if (edit && edit.value !== value) {
      const explanation = req.mode === 'half' ? '亮度量程的一半' : '当前亮度的一半'
      return {
        historyText: historyText + '用户尚需确认调节目标。',
        notice: label + '，' + explanation + '是 ' + value + '%，与模型建议不符。要调到 ' + value + '% 吗？',
        question: question(req, before, value, text, scene.selectedId, session, active),
      }
    }
  }
  return { edit: proposal(req, value), prompt: text, itemId: req.itemId }
}
