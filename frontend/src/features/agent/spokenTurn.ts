// Keep the original utterance in chat and in the provider request. Only
// normalize evidence used to cross-check a proposed, reversible placement.
// A partial utterance can establish the subject, but never a destination.
const unfinished =
  /(?:[放摆搁移换挪拖搬拉][动置]?[到至去在往向]|(?:调[整高低]?|设置?|改|换)[成为到至]|(?:请|帮我|再)[把将]|旋转|靠近|然后|(?:^|[^方朝倾意走动取趋面])向|(?:^|[^向以过往交])往)$/
// A pause separates a word from the preposition in “小玩意，向…”.
const strandedDirection = /(?:^|[，,、。…\s])(?:往|向)(?:[，,、。…\s]|嗯|呃|额|那个|这个)*$/
const interruption =
  /(?:先听我|等我|还没|没让你)(?:说|讲|说完|讲完|动)|^先?(?:等一下|等会儿?|稍等(?:一下)?|打住|停一下|等等)$/
const opening = /^(?:嗯+|呃+|额+|唔+|噢+|啊+|哦+|那个[，,、.]+|[，,。…．.])+/u
const alternatives = /(?:.+还是|或者|抑或|要么|二选一)/
const lateral = /[左右](?:手边|侧|边|方|面)/g
const restart = /(?:[哦啊呃哎]?不对|(?:哦|啊|哎|呃)不|[哦啊呃哎]?说(?:反|错)了|改(?:为|成)|更正(?:一下)?|[,，]不[,，])/
const noise = /[，,、。…\s.—！!]/g

// Match the last standalone clause before choosing a provider. This only
// withdraws the current request. Never undo, pause or delete prior work.
const withdrawal =
  /(?:^|[，,、。…！!；;：:\s]|还是|要不)(?:嗯|哎呀?|呃|那|啊|就|先|还是|干脆)*(?:算了|不用了|不要了|不弄了|不改了|不动了|不绑了|别弄了|当我没说|取消吧|取消这次(?:请求|操作|指令)?)(?:吧|啊|呀|啦)?[。!！….,，\s]*$/
export const withdrawnRequest = (text: string) => withdrawal.test(text)
export const withdrawalNotice = '这条指令未执行。之前已经生效的设置保持不变。'

// Correct only an unambiguous repair of a single left/right slot. No
// deletion, negation, quantity or device command is rewritten here.
function selfRepair(text: string) {
  const positions = [...text.matchAll(lateral)]
  if (positions.length !== 2) return text
  const [first, last] = positions
  if (first[0][0] === last[0][0]) return text
  const middle = text.slice(first.index + first[0].length, last.index)
  const before = text.slice(0, first.index),
    after = text.slice(last.index + last[0].length)
  if (/^不是$/.test(middle.replace(noise, '')) && !/不是$/.test(before)) return before + first[0] + after
  if (!restart.test(middle) || middle.replace(restart, '').replace(noise, '')) return text
  return before + last[0] + after
}

export function spokenPlacement(raw: string) {
  const clean = raw.trim().replace(opening, '')
  const text = selfRepair(clean)
  const evidence = text.replace(noise, '')
  const withoutFillers = evidence.replace(/(?:嗯|呃|额|那个|这个)+$/u, '')
  const open = strandedDirection.test(text) || unfinished.test(withoutFillers)
  const incomplete = open || interruption.test(evidence)
  const choice = alternatives.test(evidence.replace(/^(?:那)?还是/, ''))
  // Subject extraction and the follow-up question must see the same
  // empty destination. Preserve the original user text for the provider.
  return { text: open ? withoutFillers : text, incomplete, choice }
}
