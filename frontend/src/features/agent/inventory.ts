import { itemName, type AgentItem, type Insights } from './client.ts'

const normalized = (s: string) => s.toLocaleLowerCase().replace(/[\s·，。？?]/gu, '')

// Small read-only vocabulary. An item name, memo or user query is never
// treated as a program. Ambiguous matches remain a selectable list.
export function matchesInventory(item: AgentItem, query: string) {
  const raw = normalized(query)
  if (!raw) return true
  const target = raw.replace(/^(?:请问|帮我|请)?(?:查看|查一下|查询|检查|显示)?/u, '')
    .replace(/(?:最近|过去|近)?(?:半个?小时|30分钟|三十分钟)/gu, '')
    .replace(/(?:的)?(?:在哪里|在哪儿|在哪个房间|在哪|位置|坐标)$/u, '')
    .replace(/(?:的)?(?:(?:打开|关闭|开启|开关|开|关|启动|切换)(?:了|过)*(?:几次|多少次|次数)|开关记录|状态|温度|湿度|亮度)$/u, '')
  return [itemName(item), item.typeName, item.room + item.typeName, item.memo.note].some(s => {
    const label = normalized(s)
    return label.includes(raw) || !!target && label.includes(target)
  })
}

export function observationGaps(info: Pick<Insights, 'samples' | 'missingBaseline' | 'historyLimited' | 'invalidSamples'>) {
  const gaps: string[] = []
  if (!info.samples) gaps.push('本时段没有有效开关记录，无法判断实际开关次数')
  if (info.historyLimited) gaps.push('仅统计最近 501 条记录，较早的变化未计入')
  else if (info.missingBaseline && info.samples) gaps.push('缺少有效前序值，首条记录不算一次变化')
  if (info.invalidSamples) gaps.push('有 ' + info.invalidSamples + ' 条超时或无效记录，不跨缺口推算变化')
  return gaps
}
