import { ChevronLeft, LockKeyhole, RefreshCw, ShieldCheck } from 'lucide-react'
import { lazy, Suspense, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { listItems, listItemTypes, logout, type Item, type ItemType, type SessionUser } from '../api/client.ts'
import { recheckAccess } from '../api/sessionBoundary.ts'
import ItemInspector from '../components/ItemInspector.tsx'
import { Button } from '../components/ui/button.tsx'
import RoomDeviceList from '../components/workspace/RoomDeviceList.tsx'
import AccessDialog from '../features/access/AccessDialog.tsx'
import FamilyCenter from '../features/family/FamilyCenter.tsx'
import LightScreen from '../features/access/LightScreen.tsx'
import { scopeOf } from '../features/access/session.ts'
import { cn } from '../lib/utils.ts'
import { connectLiveState, useLiveStore } from '../store/liveState.ts'

const MascotLayer = lazy(() => import('../features/mascot/MascotLayer.tsx'))

/** 仅拉取授权设备，不加载户型、家庭日志、模拟环境或全屋场景。 */
type Props = { user: SessionUser; onSignedOut: () => void }

export default function DevicesPage(props: Props) {
  return props.user.panel ? <LightScreen {...props} /> : <GrantedDevices {...props} />
}

function GrantedDevices({ user, onSignedOut }: Props) {
  const [data, setData] = useState<{ items: Item[]; types: ItemType[] }>()
  const [selected, setSelected] = useState<string | null>(null)
  const [revision, setRevision] = useState(0)
  const [error, setError] = useState('')
  const [members, setMembers] = useState(false)
  const [locking, setLocking] = useState(false)
  const connected = useLiveStore((s) => s.connected)
  const item = data?.items.find((it) => it.id === selected)
  const role = user.policy?.expiresAt ? '限时访问' : '指定设备'

  useEffect(() => connectLiveState(
    () => setError('连接中断，正在重新核对状态。'),
    () => { setRevision((n) => n + 1) }, recheckAccess,
  ), [])

  useEffect(() => {
    let stale = false
    setError('')
    void Promise.all([listItems(), listItemTypes()]).then(([items, types]) => {
      if (stale) return
      const grants = user.policy?.grants ?? []
      const allowed = items.filter((it) => it.kind === 'device' && it.roomHash &&
        grants.some((g) => g.itemId === it.id && g.roomHash === it.roomHash))
      setData({ items: allowed, types })
      setSelected((id) => allowed.some((it) => it.id === id) ? id : null)
    }).catch((err) => {
      if (stale) return
      setData(undefined)
      setError(err instanceof Error ? err.message : '暂时无法读取授权设备。')
    })
    return () => { stale = true }
  }, [revision, user])

  async function lock() {
    setLocking(true)
    try {
      await logout()
      onSignedOut()
    } catch {
      toast.error('锁定失败，请检查网络后重新锁定。')
    } finally { setLocking(false) }
  }

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-bg-app text-text-primary">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border-default bg-bg-surface px-4 py-3">
        <div className="min-w-0 space-y-1">
          <h1 className="break-words text-sm font-semibold">{user.householdName || '我的家庭'} · {user.displayName || user.username}</h1>
          <p className="text-xs text-text-muted" role="status">
            {role} · {connected ? '已同步' : '等待同步，控制暂停'}
            {user.policy?.expiresAt && ' · ' + new Date(user.policy.expiresAt).toLocaleString('zh-CN') + ' 到期（本地时间）'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Suspense fallback={null}><MascotLayer userId={user?.id} storageScope={scopeOf(user)} restricted /></Suspense>
          <FamilyCenter user={user} items={data?.items ?? []} types={data?.types ?? []} />
          <Button onClick={() => setMembers(true)}><ShieldCheck className="h-4 w-4" />我的权限</Button>
          <Button variant="outline" disabled={locking} onClick={() => void lock()}><LockKeyhole className="h-4 w-4" />锁定并退出</Button>
        </div>
      </header>
      {error && <div role="alert" className="flex items-center justify-center gap-2 p-2 text-sm text-status-danger">
        {error}<Button size="sm" onClick={() => setRevision((n) => n + 1)}><RefreshCw className="h-4 w-4" />重新读取</Button>
      </div>}
      {data?.items.length === 0 ? (
        <main className="m-auto max-w-sm space-y-3 p-6 text-center">
          <ShieldCheck className="mx-auto h-8 w-8 text-accent" />
          <h2 className="text-base font-semibold">暂无获准设备</h2>
          <p className="text-sm text-text-secondary">请联系家庭管理员为这个账号分配设备。设备移到新房间后也需要重新授权。</p>
          <Button onClick={recheckAccess}>重新核验</Button>
        </main>
      ) : (
        <main className="mx-auto grid min-h-0 w-full max-w-4xl flex-1 gap-3 p-2 md:grid-cols-[minmax(300px,0.8fr)_1fr] md:p-4">
          <section aria-label="我的设备" className={cn('min-h-0 overflow-hidden rounded-lg border border-border-default bg-bg-surface', item && 'hidden md:block')}>
            <RoomDeviceList user={user} items={data?.items ?? []} types={data?.types ?? []} rooms={[]} loading={!data && !error}
              isAdmin={false} selectedItemId={selected} onSelectItem={setSelected} />
          </section>
          <section aria-label="设备详情" className={cn('min-h-0 space-y-3 overflow-auto rounded-lg border border-border-default bg-bg-surface p-4 pb-24', !item && 'hidden md:block')}>
            <Button className="md:hidden" onClick={() => setSelected(null)}><ChevronLeft className="h-4 w-4" />所有设备</Button>
            {item ? <ItemInspector key={item.id} user={user} item={item} type={data?.types.find((t) => t.key === item.typeKey)}
              rooms={[]} isAdmin={false} onBound={() => {}} onUpdate={async () => {}} onDelete={async () => {}} />
              : <p className="mt-12 text-center text-sm text-text-muted">选择一台设备，查看状态、授权时段与可用控制。</p>}
          </section>
        </main>
      )}
      {members && <AccessDialog user={user} items={data?.items ?? []} types={data?.types ?? []} onClose={() => setMembers(false)} onSignedOut={onSignedOut} />}
    </div>
  )
}
