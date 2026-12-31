import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { ApiError, getMe, type SessionUser } from '../../api/client.ts'
import { endAccess, listenForSessionChange, notifyOtherTabs } from '../../api/sessionBoundary.ts'
import { guardLiveReconnect, useLiveStore } from '../../store/liveState.ts'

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
  const inFlight = useRef<{ attempt: number; check: Promise<boolean> } | null>(null)
  const [checking, setChecking] = useState(false)
  const adopt = useCallback((user: SessionUser | null, notice?: string, replace = false, offline = false) => {
    ++pending.current
    inFlight.current = null
    const reset = replace || (!!current.current && scopeOf(current.current) !== scopeOf(user))
    if (reset) clearPrivateState()
    current.current = user
    setIdentity((last) => ({
      user, notice, phase: offline ? 'offline' : 'ready',
      revision: last.revision + (reset ? 1 : 0),
    }))
    setChecking(false)
  }, [])

  const verify = useCallback((replace = false) => {
    // pageshow、visibilitychange 与断线重试可能同时到达。撤权通知必须覆盖旧请求。
    if (!replace && inFlight.current?.attempt === pending.current) return inFlight.current.check
    const attempt = ++pending.current
    const before = current.current
    if (before) mask()
    setChecking(true)
    const check = getMe().then((me) => {
      if (pending.current !== attempt) return false
      if (before && me.id !== before.id) {
        adopt(null, '其他页面已切换账号。请重新登录。')
        return false
      }
      adopt(me, undefined, replace)
      return !replace && !!before && scopeOf(before) === scopeOf(me)
    }).catch((err) => {
      if (pending.current !== attempt) return false
      if (err instanceof ApiError && err.status === 401) {
        adopt(null, before ? '会话已失效，请重新登录。' : undefined)
      } else {
        adopt(null, '暂时无法核验登录状态。请检查网络后重新连接。', true, true)
      }
      return false
    })
    inFlight.current = { attempt, check }
    return check
  }, [adopt])

  useLayoutEffect(() => {
    if (!checking && !document.hidden) reveal()
  }, [checking, identity])

  useEffect(() => {
    const releaseGuard = guardLiveReconnect(verify)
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
    let reconnectOnResume = false
    const suspend = () => {
      if (!current.current) return
      mask()
      // 冻结前发出的身份请求可能在恢复后才返回。不能合并两次前台周期的核验。
      if (inFlight.current) {
        ++pending.current
        inFlight.current = null
        // 被打断的检查若正在给断线重连放行，旧连接已停止，需在身份核验后重新建立。
        reconnectOnResume ||= !useLiveStore.getState().connected
      }
    }
    const resume = () => {
      if (current.current) void verify(reconnectOnResume)
      else reveal()
      reconnectOnResume = false
    }
    const visible = () => document.hidden ? suspend() : resume()
    const show = (e: PageTransitionEvent) => { if (e.persisted) resume() }
    document.addEventListener('visibilitychange', visible)
    window.addEventListener('pagehide', suspend)
    window.addEventListener('pageshow', show)
    void verify()
    return () => {
      ++pending.current
      releaseGuard()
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
