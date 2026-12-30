import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { hasBuildChanged, onBuildChange } from '../../api/buildFence.ts'
import { publicConfig, type PublicConfig } from '../../api/client.ts'

/** 前台定期核对。配置失联时保留已确认的版本，未知部署默认不开放访客演示。 */
export function usePublicConfig() {
  const [config, setConfig] = useState<PublicConfig>()
  const changed = useSyncExternalStore(onBuildChange, hasBuildChanged)
  const pending = useRef<Promise<void> | undefined>(undefined)
  const refresh = useCallback(() => {
    if (!pending.current && !hasBuildChanged()) {
      pending.current = publicConfig()
        .then((value) => { if (!hasBuildChanged()) setConfig(value) })
        .catch(() => { /* 网络恢复、手动重新连接或下一次前台轮询时再尝试 */ })
        .finally(() => { pending.current = undefined })
    }
    return pending.current
  }, [])
  useEffect(() => {
    if (changed) return
    const visible = () => { if (!document.hidden) void refresh() }
    void refresh()
    const timer = window.setInterval(visible, 60_000)
    document.addEventListener('visibilitychange', visible)
    window.addEventListener('online', visible)
    window.addEventListener('pageshow', visible)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', visible)
      window.removeEventListener('online', visible)
      window.removeEventListener('pageshow', visible)
    }
  }, [changed, refresh])
  return { config, changed, refresh }
}
