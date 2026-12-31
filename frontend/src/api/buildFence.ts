import type { PublicConfig } from './client.ts'
import { endAccess } from './sessionBoundary.ts'

// 每个页面记住第一次收到的构建标识。仅刷新整个文档后允许切换，避免旧代码继续发出新请求。
let buildId = ''
let channelVersion = ''
let changed = false
const subscribers = new Set<() => void>()

export const hasBuildChanged = () => changed
export const onBuildChange = (fn: () => void) => {
  subscribers.add(fn)
  return () => { subscribers.delete(fn) }
}

function check(replaced = false) {
  if (!changed && replaced) {
    changed = true
    endAccess()
    subscribers.forEach((fn) => fn())
  }
  if (changed) throw new Error('服务版本已切换，请刷新后核对最新状态。')
}

export function currentBuildHeaders(): Record<string, string> {
  check()
  return buildId ? { 'X-App-Build': buildId } : {}
}

export function observeBuild(value?: string | null) {
  const incoming = value?.trim()
  check(!!incoming && !!buildId && buildId !== incoming)
  if (incoming) buildId = incoming
}

export function observeConfig(config: PublicConfig) {
  observeBuild(config.buildId)
  const incoming = JSON.stringify([config.channel, config.version, config.demo])
  check(!!channelVersion && channelVersion !== incoming)
  channelVersion = incoming
  return config
}
