import { useEffect, useRef, useState } from 'react'
import {
  cancelMijiaQRSession,
  createMijiaQRSession,
  getMijiaQRSession,
  type MijiaCloudRegion,
  type MijiaQRSessionSnapshot,
} from '../../api/client.ts'

function release(id?: string) {
  // A lost cancellation (offline, navigation) is bounded by the server TTL.
  if (id) void cancelMijiaQRSession(id).catch(() => {})
}

/** One scan per dialog. A late poll cannot replace a newer session or repopulate a closed dialog. */
export function useMijiaScan() {
  const [region, setRegion] = useState<MijiaCloudRegion>('cn')
  const [session, setSession] = useState<MijiaQRSessionSnapshot>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const controller = useRef<AbortController | null>(null)
  const live = useRef<string | undefined>(undefined)

  function clear(nextRegion = region) {
    release(live.current)
    live.current = undefined
    controller.current?.abort()
    controller.current = null
    setSession(undefined)
    setError('')
    setLoading(false)
    setRegion(nextRegion)
  }

  function committed() {
    // Committing consumes this one-time session on the server.
    live.current = undefined
    clear()
  }

  async function start() {
    clear()
    const task = new AbortController()
    controller.current = task
    setLoading(true)
    try {
      const next = await createMijiaQRSession(region, AbortSignal.any([task.signal, AbortSignal.timeout(30000)]))
      if (task.signal.aborted) release(next.sessionId)
      else {
        live.current = next.sessionId
        setSession(next)
      }
    } catch (e) {
      if (!task.signal.aborted) setError(e instanceof Error ? e.message : '暂时无法获取米家二维码')
    } finally {
      if (!task.signal.aborted) setLoading(false)
    }
  }

  useEffect(
    () => () => {
      controller.current?.abort()
      release(live.current)
      live.current = undefined
    },
    [],
  )

  useEffect(() => {
    if (!session || !['pending', 'ready'].includes(session.status)) return
    const task = controller.current
    if (!task) return
    const deadline = Date.parse(session.expiresAt)
    const expires = window.setTimeout(
      () => {
        if (task.signal.aborted) return
        task.abort()
        release(live.current)
        live.current = undefined
        setSession({ ...session, status: 'expired', devices: undefined, qrImageDataUrl: undefined })
      },
      Math.max(0, deadline - Date.now()),
    )
    const timer =
      session.status === 'pending'
        ? window.setTimeout(async () => {
            try {
              const next = await getMijiaQRSession(
                session.sessionId,
                AbortSignal.any([task.signal, AbortSignal.timeout(12000)]),
              )
              if (task.signal.aborted) return
              if (next.sessionId !== session.sessionId || next.region !== session.region) {
                throw new Error('扫码信息已变化，请重新获取二维码。')
              }
              setSession(next)
            } catch (e) {
              if (task.signal.aborted) return
              setError(e instanceof Error ? e.message : '暂时无法读取扫码结果')
              release(live.current)
              live.current = undefined
              setSession(undefined)
            }
          }, 2000)
        : undefined
    return () => {
      window.clearTimeout(timer)
      window.clearTimeout(expires)
    }
  }, [session])

  return { region, session, error, loading, start, clear, committed }
}
