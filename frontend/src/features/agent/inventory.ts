import { itemName, type AgentItem } from './client.ts'

const normalized = (s: string) => s.toLocaleLowerCase().replace(/[\s·，。？?]/gu, '')

// Small read-only vocabulary. An item name, memo or user query is never
// treated as a program. Ambiguous matches remain a selectable list.
export function matchesInventory(item: AgentItem, query: string) {
  const raw = normalized(query)
  if (!raw) return true
  const target = raw.replace(/^(?:请问|帮我|请)?(?:查看|查一下|查询|检查|显示)?/u, '')
    .replace(/(?:最近|过去|近)?(?:半个?小时|30分钟|三十分钟)/gu, '')
    .replace(/(?:的)?(?:(?:打开|关闭|开启|开关|开|关|启动|切换)(?:了|过)*(?:几次|多少次|次数)|开关记录|状态|温度|湿度|亮度)$/u, '')
  return [itemName(item), item.typeName, item.room + item.typeName, item.memo.note].some(s => {
    const label = normalized(s)
    return label.includes(raw) || !!target && label.includes(target)
  })
}
