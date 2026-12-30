const channel = 'smart-home:account'
const expired = 'smart-home:session-expired'
const changed = 'smart-home:policy-changed'

let access = new AbortController()
let activeChannel: BroadcastChannel | undefined

export function accessSignal() {
  return access.signal
}

/** 旧页面的挂起请求、上次运行编号、对话与外发授权不能跟随账号切换。 */
export function endAccess() {
  access.abort(new Error('会话已更新，请重新读取数据。'))
  access = new AbortController()
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i)
      if (key?.startsWith('smarthome:butler-') || key?.startsWith('smarthome:lastRunId')) {
        sessionStorage.removeItem(key)
      }
    }
  } catch { /* 无痕模式不保证可用 */ }
}

export function expireSession() {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(expired))
}

export function recheckAccess() {
  window.dispatchEvent(new Event(changed))
}

/** 只广播无内容的失效信号。任何账户和权限数据仍通过服务端获取。 */
export function notifyOtherTabs() {
  // 同一页面新建的另一个频道也会通知自己，发送方必须复用当前标签页的接收频道。
  if (activeChannel) {
    try {
      activeChannel.postMessage('changed')
      return
    } catch { /* 降级到 storage */ }
  }
  try { localStorage.setItem(channel, String(Date.now())) } catch { /* 恢复页面时仍会重验 */ }
}

export function listenForSessionChange(onChange: (reason: 'expired' | 'review' | 'changed') => void) {
  const sessionExpired = () => onChange('expired')
  const refresh = () => onChange('review')
  const storageChange = (e: StorageEvent) => { if (e.key === channel) onChange('changed') }
  let bc: BroadcastChannel | undefined
  try {
    bc = new BroadcastChannel(channel)
    bc.onmessage = (e) => { if (e.data === 'changed') onChange('changed') }
    activeChannel = bc
  } catch { /* 禁用跨标签通道时使用 storage 事件 */ }
  window.addEventListener('storage', storageChange)
  window.addEventListener(expired, sessionExpired)
  window.addEventListener(changed, refresh)
  return () => {
    if (activeChannel === bc) activeChannel = undefined
    bc?.close()
    window.removeEventListener('storage', storageChange)
    window.removeEventListener(expired, sessionExpired)
    window.removeEventListener(changed, refresh)
  }
}
