import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { ApiError, getMe, type SessionUser } from '../../api/client.ts'
import { endAccess, listenForSessionChange, notifyOtherTabs } from '../../api/sessionBoundary.ts'
import { useLiveStore } from '../../store/liveState.ts'

type Identity = {
  user: SessionUser | null
  phase: 'checking' | 'ready' | 'offline'
  notice?: string
  revision: number
}

export function scopeOf(user?: SessionUser | null) {
  return user ? [user.id, user.householdId, user.role, user.accessRevision].join('/') : ''
}

function clearPrivateState() {
  endAccess()
  useLiveStore.getState().reset()
  toast.dismiss()
}

// 覆盖整个文档（含 Radix 弹层）以避免后台页恢复时先闪现旧户型。
const mask = () => { document.documentElement.dataset.checkingAccess = '1' }
const reveal = () => { delete document.documentElement.dataset.checkingAccess }

export function useSession() {
  const [identity, setIdentity] = useState<Identity>({ user: null, phase: 'checking', revision: 0 })
  const current = useRef<SessionUser | null>(null)
  const pending = useRef(0)
  const [checking, setChecking] = useState(false)
  const adopt = useCallback((user: SessionUser | null, notice?: string, replace = false, offline = false) => {
    ++pending.current
    const reset = replace || (!!current.current && scopeOf(current.current) !== scopeOf(user))
    if (reset) clearPrivateState()
    current.current = user
    setIdentity((last) => ({
      user, notice, phase: offline ? 'offline' : 'ready',
      revision: last.revision + (reset ? 1 : 0),
    }))
    setChecking(false)
  }, [])

  const verify = useCallback(async (replace = false) => {
    const attempt = ++pending.current
    const before = current.current
    if (before) mask()
    setChecking(true)
    try {
      const me = await getMe()
      if (pending.current !== attempt) return
      if (before && me.id !== before.id) {
        adopt(null, '其他页面已切换账号。请重新登录。')
      } else {
        adopt(me, undefined, replace)
      }
    } catch (err) {
      if (pending.current !== attempt) return
      if (err instanceof ApiError && err.status === 401) {
        adopt(null, before ? '会话已失效，请重新登录。' : undefined)
      } else {
        adopt(null, '暂时无法核验登录状态。请检查网络后重新连接。', true, true)
      }
    }
  }, [adopt])

  useLayoutEffect(() => {
    if (!checking && !document.hidden) reveal()
  }, [checking, identity])

  useEffect(() => {
    const close = listenForSessionChange((reason) => {
      if (reason === 'review') {
        void verify(true)
      } else if (current.current || reason === 'expired') {
        adopt(null, reason === 'expired' ? '登录已失效，请重新登录。' : '其他页面已退出或切换账号。', true)
      } else {
        // 另一窗口刚登录，不把其家庭自动展示在这张登录页。
        adopt(null, '账号状态已变更。可刷新页面重新核验。', true)
      }
    })
    const suspend = () => {
      if (current.current) mask()
    }
    const resume = () => {
      if (current.current) void verify()
      else reveal()
    }
    const visible = () => document.hidden ? suspend() : resume()
    const show = (e: PageTransitionEvent) => { if (e.persisted) resume() }
    document.addEventListener('visibilitychange', visible)
    window.addEventListener('pagehide', suspend)
    window.addEventListener('pageshow', show)
    void verify()
    return () => {
      ++pending.current
      close()
      document.removeEventListener('visibilitychange', visible)
      window.removeEventListener('pagehide', suspend)
      window.removeEventListener('pageshow', show)
    }
  }, [verify, adopt])

  useEffect(() => {
    const expires = Date.parse(identity.user?.policy?.expiresAt ?? '')
    if (!Number.isFinite(expires)) return
    // 长于浏览器最大定时器的访客授权分段等待，避免到期后发起轮询风暴。
    let timer: number | undefined
    const wait = () => {
      const remaining = expires - Date.now()
      if (remaining <= 0) {
        adopt(null, '本次家庭访问已到期，请向管理员申请新的授权。', true)
        return
      }
      timer = window.setTimeout(wait, Math.min(remaining, 2_000_000_000))
    }
    wait()
    return () => window.clearTimeout(timer)
  }, [identity.user, adopt])

  const signedIn = useCallback((user: SessionUser) => {
    adopt(user)
    notifyOtherTabs()
  }, [adopt])
  const signedOut = useCallback(() => {
    adopt(null, undefined, true)
    notifyOtherTabs()
  }, [adopt])
  return { ...identity, update: adopt, signedIn, signedOut, retry: verify, checking }
}
