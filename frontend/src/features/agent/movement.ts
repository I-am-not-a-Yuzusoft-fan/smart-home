import type { MoveRequest } from './client.ts'

type Target = { id: string; name: string; typeKey: string; room?: string; typeName?: string }
const table = (key: string) => key === 'desk' || key === 'table'
const lamp = (key: string) => key === 'desk_lamp' || key === 'lamp'

// Only an explicit correction undoes an edit. Never interpret questions or negations as undo.
export function isAgentUndo(prompt: string) {
  const text = prompt
    .normalize('NFKC')
    .replace(/\s|[。！!，,]/g, '')
    .replace(/^(?:请|麻烦)?(?:帮我)?/, '')
  if (/^(取消|错了|不合适|不对|有误)$/.test(text)) return false
  const command =
    /^(?:撤销|撤回|回退|还原|取消)(?:(?:刚才|刚刚|上一次|上一步|这一次|这次|当前)的?)?(?:操作|导入|绘图|绘制|画图|移动|修改|渲染|编辑|户型|布局)?(?:吧|一下)?$/
  const feedback =
    /^(?:你|刚才|刚刚)?(?:这个|这次|这张图|这张户型图|这个户型|刚才|这一步)?(?:画|绘制|移|挪|摆|放|导入|移动|位置|布局|户型)?(?:的|得)?(?:不对|不合适|错了|有误)(?:了|吧|一下|重新来|(?:请|帮我)?撤回|(?:请|帮我)?撤销)?$/
  return command.test(text) || feedback.test(text)
}
export function editInstruction(text: string) {
  return !/(?<!识)别|不要|不用|不想|不能|不移|取消|撤销|撤回|如果|假设|建议|如何|怎么|能否|是否|可不可以|可以吗|[?？吗]|先不|暂不|什么|为什么|能不能|有没有|不该|不应|不准|不会|讨论|讲解|举例|解释|不对|[“”「」"]/.test(
    text,
  )
}

export function isMovement(prompt: string) {
  return /移|挪|搬|放到|放在|[向往][上下左右]\s*(?:半|\d)/.test(prompt)
}
export function moveCommand(prompt: string, items: Target[], selectedId?: string): MoveRequest {
  const s = prompt.normalize('NFKC').replace(/\s/g, '').toLowerCase().replace('半米', '0.5米')
  if (!editInstruction(prompt) || /[+-]\d|[一二三四五六七八九十]米/.test(s))
    throw Error('请明确要移动的物品、方向和距离，例如“茶几向右移动 30 厘米”。')
  const explicit = items.filter((i) => s.includes(i.name.normalize('NFKC').replace(/\s/g, '').toLowerCase()))
  const names = explicit.length ? explicit : items.filter((i) => i.typeName && s.includes(i.typeName))
  const matches = names.filter((i) => !names.some((o) => o.name !== i.name && o.name.includes(i.name)))
  const namedRoom = matches.filter((i) => i.room && s.includes(i.room))
  const referring = /它|这件|这个|选中|刚才那个|当前物品/.test(s) || /^(请|再|继续)?[往向]?[左右上下]/.test(s)
  const clicked = referring ? items.find((i) => i.id === selectedId) : undefined
  const selection = namedRoom.length
    ? namedRoom
    : !matches.length && referring
      ? items.filter((i) => i.id === selectedId)
      : matches
  if (
    clicked &&
    lamp(clicked.typeKey) &&
    selection.length === 1 &&
    table(selection[0].typeKey) &&
    s.includes(selection[0].name + '上')
  ) {
    return { itemId: clicked.id, ontoId: selection[0].id, dx: 0, dy: 0 }
  }
  const upper = selection.filter((i) => lamp(i.typeKey))
  const lower = selection.filter((i) => table(i.typeKey))
  if (
    upper.length === 1 &&
    lower.length === 1 &&
    selection.length === 2 &&
    s.includes(lower[0].name + '上') &&
    !/[左右上下]\d/.test(s)
  ) {
    return { itemId: upper[0].id, ontoId: lower[0].id, dx: 0, dy: 0 }
  }
  if (selection.length !== 1) throw Error('请指定一件物品的完整名称，重名时加上房间。')
  const direction = s.replace(selection[0].name, '').match(/[左右上下]/g)
  const n = s.match(/(\d+(?:\.\d+)?)(厘米|公分|cm|米|m)/g)
  if (direction?.length !== 1 || n?.length !== 1) throw Error('一次请指定一个方向和距离，例如“把茶几向右移 30 厘米”。')
  const value = Number.parseFloat(n[0]) * (/厘米|公分|cm/.test(n[0]) ? 1 : 100)
  if (!Number.isFinite(value) || value < 0.1 || value > 5000) throw Error('请将距离控制在 0.1 至 5000 厘米。')
  const d = direction[0]
  return {
    itemId: selection[0].id,
    dx: d === '左' ? -value : d === '右' ? value : 0,
    dy: d === '上' ? -value : d === '下' ? value : 0,
  }
}

// An untrusted model must not substitute another target or reverse an explicit distance.
export function verifyModelMove(prompt: string, items: Target[], selectedId: string | undefined, move: MoveRequest) {
  const referred = /它|选中|这件|这个|^(?:请|再|继续)?[往向]?[左右上下]/.test(prompt)
  const named = items.filter((i) => prompt.includes(i.name))
  if (
    !items.some((i) => i.id === move.itemId) ||
    (referred && selectedId !== move.itemId) ||
    (!referred && named.length && !named.some((i) => i.id === move.itemId)) ||
    (move.ontoId && named.length && !named.some((i) => i.id === move.ontoId))
  ) {
    throw Error('模型给出的目标与指令不符，未移动。请点选或指定完整名称。')
  }
  if (
    (referred || named.length) &&
    /[左右上下]/.test(prompt) &&
    /(\d+(\.\d+)?\s*(厘米|公分|cm|米|m)|半米)/i.test(prompt)
  ) {
    const exact = moveCommand(prompt, items, selectedId)
    if (
      exact.itemId !== move.itemId ||
      exact.ontoId !== move.ontoId ||
      Math.abs(exact.dx - move.dx) > 0.01 ||
      Math.abs(exact.dy - move.dy) > 0.01
    )
      throw Error('模型给出的位移与指令不符，未移动。请核对物品和距离。')
  }
}
