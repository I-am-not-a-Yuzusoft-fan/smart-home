import { Lightbulb, LogOut, RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { logout, request, type SessionUser } from '../../api/client.ts'
import { Button } from '../../components/ui/button.tsx'

type Light = { slot: number; revision: string; control: boolean; on: boolean | null }

export default function LightScreen({ user, onSignedOut }: { user: SessionUser; onSignedOut: () => void }) {
  const [lamps, setLamps] = useState<Light[]>()
  const [revision, setRevision] = useState(0)
  const [waiting, setWaiting] = useState(false)
  const [offline, setOffline] = useState(false)
  const [message, setMessage] = useState('')
  const expires = user.policy?.expiresAt

  // Deliberately avoid the general device query, state feed and assistant.
  // Poll only the redacted summary, without overlapping requests or hidden tabs.
  useEffect(() => {
    if (waiting) return
    let seq = 0
    let timer: number | undefined
    const controller = new AbortController()
    async function load() {
      const current = ++seq
      if (document.hidden) return
      try {
        const result = await request<{ lamps: Light[] }>('/api/panel', {
          signal: AbortSignal.any([AbortSignal.timeout(4_000), controller.signal]),
        })
        if (current !== seq) return
        setLamps(result.lamps)
        setOffline(false)
      } catch {
        if (current !== seq) return
        setLamps(undefined)
        setOffline(true)
      } finally {
        if (current === seq) timer = window.setTimeout(load, 1_500)
      }
    }
    function visibility() {
      seq++
      window.clearTimeout(timer)
      setLamps(undefined)
      if (!document.hidden) void load()
    }
    document.addEventListener('visibilitychange', visibility)
    void load()
    return () => {
      seq++
      controller.abort()
      document.removeEventListener('visibilitychange', visibility)
      window.clearTimeout(timer)
    }
  }, [revision, waiting])

  async function change(light: Light) {
    if (waiting || !light.control || light.on == null) return
    setMessage('')
    setWaiting(true)
    try {
      await request('/api/panel', {
        method: 'POST',
        body: JSON.stringify({ slot: light.slot, revision: light.revision, on: !light.on, requestId: crypto.randomUUID() }),
      })
      setMessage(light.slot + ' 号灯的操作已受理，以下状态以回读为准。')
    } catch {
      setMessage('操作未确认，可能处于使用保护中。请先核对灯光状态，系统不会重发。')
    } finally {
      setLamps(undefined)
      setWaiting(false)
    }
  }

  async function leave() {
    setWaiting(true)
    try {
      await logout()
      onSignedOut()
    } catch {
      setMessage('退出未确认，请检查网络并重新退出。')
    } finally { setWaiting(false) }
  }

  return (
    <main className="min-h-dvh bg-bg-app px-5 py-8 text-text-primary">
      <div className="mx-auto max-w-3xl space-y-6">
        <header className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-xl font-semibold">{user.displayName}</h1>
            <p className="mt-1 text-sm text-text-secondary">临时共享 · 仿真灯光{expires && ' · 本机时间 ' + new Date(expires).toLocaleString('zh-CN') + ' 到期'}</p>
          </div>
          <Button variant="outline" disabled={waiting} onClick={() => void leave()}><LogOut className="size-4" />退出共享屏</Button>
        </header>
        <p role="status" className="text-sm text-text-secondary">{waiting ? '正在核对操作，请稍候…' : offline ? '暂时无法核验，已隐藏状态。正在重连…' : message || (lamps ? '仅展示管理员选定的灯光。' : '正在读取灯光状态…')}</p>
        <div className="grid gap-4 sm:grid-cols-2">
          {lamps?.map((v) => <section key={v.slot} className="rounded-xl border border-border-default bg-bg-surface p-5 shadow-sm">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-lg font-semibold">{v.slot} 号灯</h2>
              <Lightbulb aria-hidden className={v.on ? 'size-8 text-accent' : 'size-8 text-text-muted'} />
            </div>
            <p className="my-5 text-3xl font-medium">{v.on == null ? '未采样' : v.on ? '已开' : '已关'}</p>
            {v.control && v.on != null
              ? <Button className="min-h-12 w-full text-lg" disabled={waiting} onClick={() => void change(v)}>{v.on ? '关闭' : '打开'}{v.slot} 号灯</Button>
              : <p className="text-sm text-text-muted">{v.on == null ? '状态未知，暂不可操作' : '仅可查看'}</p>}
          </section>)}
        </div>
        {!lamps?.length && <div className="flex flex-wrap items-center gap-3">
          {lamps && <p>暂无可查看的灯光，请联系家庭管理员。</p>}
          <Button variant="outline" disabled={waiting} onClick={() => setRevision((n) => n + 1)}><RefreshCw className="size-4" />重新核验</Button>
        </div>}
      </div>
    </main>
  )
}
