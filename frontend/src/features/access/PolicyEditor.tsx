import { Clock3, Copy, ShieldCheck } from 'lucide-react'
import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import {
  issueVisit, savePolicy, type AccessPolicy, type DeviceGrant, type HouseholdMember,
  type Item, type ItemType,
} from '../../api/client.ts'
import { Button } from '../../components/ui/button.tsx'
import { Input } from '../../components/ui/input.tsx'
import { cn } from '../../lib/utils.ts'
import { describeWindow, makePolicy, restrictToRoom, sensitive } from './access.ts'

type Props = {
  member?: HouseholdMember
  items: Item[]
  types: ItemType[]
  zone: string
  onClose: () => void
  onSaved: () => void
}

function toLocalInput(iso?: string) {
  if (!iso) return ''
  const t = new Date(iso)
  return new Date(t.getTime() - t.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}

/** 房间批量操作只影响当前归属明确的设备。新设备和移位设备必须重新勾选。 */
export default function PolicyEditor({ member, items, types, zone, onClose, onSaved }: Props) {
  const visitor = !member
  const [restricted, setRestricted] = useState(visitor || !!member?.policy?.restricted)
  const [expiresAt, setExpiresAt] = useState(() => visitor
    ? new Date(Date.now() + 2 * 3600000).toISOString() : member?.policy?.expiresAt)
  const [error, setError] = useState('')
  const [issuing, setIssuing] = useState(false)
  const [invite, setInvite] = useState<{ inviteToken: string; expiresAt: string }>()
  const [confirm, setConfirm] = useState<AccessPolicy>()

  const eligible = useMemo(() => items.filter((i) => i.kind === 'device' && i.roomHash), [items])
  const rooms = useMemo(() => {
    const map = new Map<string, Item[]>()
    for (const item of eligible) map.set(item.roomHash!, [...(map.get(item.roomHash!) ?? []), item])
    return Array.from(map.entries())
  }, [eligible])
  const previous = member?.policy?.grants ?? []
  const initial = previous.filter((g) => eligible.some((i) => i.id === g.itemId && i.roomHash === g.roomHash))
  const [grants, setGrants] = useState<DeviceGrant[]>(initial)

  function patch(itemId: string, update: Partial<DeviceGrant>) {
    setGrants((list) => list.map((g) => g.itemId === itemId ? { ...g, ...update } : g))
  }

  async function save() {
    if (issuing || !confirm) return
    setIssuing(true)
    setError('')
    try {
      const policy = makePolicy(confirm, visitor, Date.now())
      if (member) {
        await savePolicy(member.id, policy)
        toast.success('已更新该成员权限')
        onSaved()
      } else {
        setInvite(await issueVisit(policy))
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '没有保存。请重试。')
    } finally {
      setIssuing(false)
      setConfirm(undefined)
    }
  }

  function preview() {
    try {
      setError('')
      const constrained = grants.map((grant) => {
        const item = eligible.find((it) => it.id === grant.itemId && it.roomHash === grant.roomHash)
        if (!item) throw new Error('设备归属已变化，请关闭后重试。')
        if (sensitive(item) || !grant.control) return { itemId: item.id, roomHash: item.roomHash, control: false }
        const keys = types.find((t) => t.key === item.typeKey)?.capabilities
          .filter((c) => c.writable && (!grant.capabilities?.length || grant.capabilities.includes(c.key)))
          .map((c) => c.key)
        if (!keys?.length) throw new Error('请重新选择可用的控制能力。')
        return { ...grant, capabilities: keys }
      })
      setConfirm(makePolicy({ restricted, expiresAt, grants: constrained }, visitor, Date.now()))
    } catch (err) {
      setError(err instanceof Error ? err.message : '请检查授权范围。')
    }
  }

  if (invite) return (
    <section className="space-y-4 py-2">
      <h3 className="font-semibold">访客码已生成</h3>
      <p className="text-sm leading-relaxed text-text-secondary">
        请仅发给本次访客。使用普通成员账号绑定一次后即失效，已加入的访客可在成员列表提前移除。
      </p>
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-bg-subtle p-3">
        <code className="select-all break-all text-sm">{invite.inviteToken}</code>
        <Button size="sm" onClick={async () => {
          try { await navigator.clipboard.writeText(invite.inviteToken); toast.success('访客码已复制') }
          catch { toast.error('请手动选中访客码复制') }
        }}><Copy className="h-4 w-4" />复制</Button>
      </div>
      <p className="text-sm">授权截止到 {new Date(invite.expiresAt).toLocaleString('zh-CN', { timeZone: zone })}（{zone}）</p>
      <Button onClick={onClose}>返回成员列表</Button>
    </section>
  )

  return (
    <div className="flex min-h-0 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="break-words text-sm font-semibold">{member ? `设置 ${member.displayName || member.username} 的权限` : '临时访客 · 一次性绑定'}</h3>
        <Button variant="ghost" size="sm" disabled={issuing} onClick={onClose}>返回成员列表</Button>
      </div>
      {!confirm ? (
        <div className="min-h-0 space-y-3 overflow-auto pr-1 text-sm">
          {!visitor && (
            <label className="flex cursor-pointer items-center gap-2 rounded-md border border-border-default p-3">
              <input type="checkbox" checked={restricted} onChange={(e) => setRestricted(e.target.checked)} />
              仅查看指定设备，单独授权可执行的操作
            </label>
          )}
          {!restricted ? (
            <p className="leading-relaxed text-text-secondary">普通成员可查看家庭户型并使用共享设备和场景。儿童、室友和临时照护者建议开启指定授权。</p>
          ) : (
            <>
              <div className="space-y-2 rounded-md bg-bg-subtle p-3">
                <label className="flex flex-wrap items-center gap-2">
                  <Clock3 className="h-4 w-4" />
                  到期时间（本机 {Intl.DateTimeFormat().resolvedOptions().timeZone}）
                  <Input type="datetime-local" className="w-auto max-w-full bg-bg-surface" value={toLocalInput(expiresAt)}
                    onChange={(e) => setExpiresAt(e.target.value ? new Date(e.target.value).toISOString() : undefined)} />
                </label>
                <p className="text-xs leading-relaxed text-text-muted">
                  {visitor ? '最长 30 天。' : '留空则长期有效。'}
                  每日控制时段按住宅时间（{zone}）执行，时段外仍可查看。房间批选仅添加当前设备的查看权。
                </p>
              </div>
              {previous.length !== initial.length && (
                <p role="status" className="text-xs text-status-warning">有设备已删除或换房，保存时将移除旧授权。请核对归属后重新勾选。</p>
              )}
              {rooms.length === 0 && <p className="text-text-muted">没有可授权的设备。请先在户型中确认设备的房间归属。</p>}
              {rooms.map(([hash, devices]) => {
                const label = devices[0].roomName || '未命名房间'
                const all = devices.every((i) => grants.some((g) => g.itemId === i.id))
                return (
                  <fieldset key={hash} className="rounded-md border border-border-default px-3 pb-1.5">
                    <legend className="px-1 text-sm font-semibold">
                      <label className="flex min-h-8 cursor-pointer items-center gap-2">
                        <input type="checkbox" checked={all} onChange={() => setGrants(restrictToRoom(grants, devices, hash, !all))} />
                        {label}（{devices.length}）
                      </label>
                    </legend>
                    {devices.map((item) => {
                      const grant = grants.find((g) => g.itemId === item.id)
                      const writable = types.find((t) => t.key === item.typeKey)?.capabilities.filter((c) => c.writable) ?? []
                      const readOnly = sensitive(item) || writable.length === 0
                      const title = label + ' ' + item.name
                      return (
                        <div key={item.id} className="space-y-2 border-b border-border-default/70 py-2 last:border-0">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <label className="flex min-h-8 cursor-pointer items-center gap-2">
                              <input type="checkbox" aria-label={title + ' 可见'} checked={!!grant} onChange={(e) =>
                                setGrants(e.target.checked ? [...grants, { itemId: item.id, roomHash: hash, control: false }] : grants.filter((g) => g.itemId !== item.id))} />
                              {item.name}
                            </label>
                            {grant && !readOnly ? (
                              <label className="flex min-h-8 cursor-pointer items-center gap-2">
                                <input type="checkbox" checked={grant.control} aria-label={title + ' 允许控制'} onChange={(e) =>
                                  patch(item.id, { control: e.target.checked, capabilities: e.target.checked ? writable.map((c) => c.key) : undefined, start: undefined, end: undefined })} />
                                允许控制
                              </label>
                            ) : readOnly ? <span className="text-xs text-text-muted">仅可查看</span> : null}
                          </div>
                          {grant?.control && !readOnly && (
                            <div className="space-y-2 rounded-md bg-bg-subtle p-2.5 text-xs">
                              <div className="flex flex-wrap gap-x-3 gap-y-1">
                                {writable.map((cap) => {
                                  const keys = grant.capabilities?.length ? grant.capabilities : writable.map((c) => c.key)
                                  return (
                                    <label key={cap.key} className="flex min-h-7 cursor-pointer items-center gap-1.5">
                                      <input type="checkbox" checked={keys.includes(cap.key)} aria-label={title + ' ' + cap.name} onChange={(e) => {
                                        const next = e.target.checked ? [...keys, cap.key] : keys.filter((k) => k !== cap.key)
                                        if (next.length) patch(item.id, { capabilities: next })
                                        else patch(item.id, { control: false, start: undefined, end: undefined, capabilities: undefined })
                                      }} />
                                      {cap.name}
                                    </label>
                                  )
                                })}
                              </div>
                              <div className="flex flex-wrap items-center gap-2">
                                <Button variant={grant.start || grant.end ? 'soft' : 'outline'} size="xs"
                                  aria-label={title + ' 限制时段'} aria-pressed={!!(grant.start || grant.end)}
                                  onClick={() => patch(item.id, grant.start || grant.end ? { start: undefined, end: undefined } : { start: '07:00', end: '22:00' })}>
                                  {grant.start || grant.end ? '取消时段限制' : '设置时段'}
                                </Button>
                                {grant.start || grant.end ? (
                                  <>
                                    <Input type="time" aria-label={title + ' 起始'} className="h-8 w-auto bg-bg-surface text-xs" value={grant.start ?? ''}
                                      onChange={(e) => patch(item.id, { start: e.target.value })} />
                                    {grant.start && grant.end && grant.start > grant.end ? '至次日' : '至'}
                                    <Input type="time" aria-label={title + ' 截止'} className="h-8 w-auto bg-bg-surface text-xs" value={grant.end ?? ''}
                                      onChange={(e) => patch(item.id, { end: e.target.value })} />
                                  </>
                                ) : <span>全天可用</span>}
                              </div>
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </fieldset>
                )
              })}
              {items.some((i) => i.kind === 'device' && !i.roomHash) && <p className="text-xs text-text-muted">未分配房间的设备不在可选范围。</p>}
            </>
          )}
        </div>
      ) : (
        <section className="min-h-0 space-y-3 overflow-auto text-sm">
          <h4 className="flex items-center gap-2 font-semibold"><ShieldCheck className="h-4 w-4 text-accent" />核对访问范围</h4>
          {!confirm.restricted && <p className="text-status-warning">将允许访问家庭户型、场景及共享设备。</p>}
          {confirm.restricted && !confirm.grants.length && <p>该成员仍在家庭中，但将无法访问任何设备。</p>}
          {confirm.expiresAt && <p>住宅时间 {new Date(confirm.expiresAt).toLocaleString('zh-CN', { timeZone: zone })} 到期</p>}
          {confirm.grants.map((g) => {
            const item = items.find((i) => i.id === g.itemId)
            const caps = types.find((t) => t.key === item?.typeKey)?.capabilities
            return (
              <div key={g.itemId} className="flex flex-wrap justify-between gap-2 rounded-md bg-bg-subtle p-2.5">
                <span>{item?.roomName} · {item?.name}</span>
                <span className={cn('text-xs', g.control ? 'text-accent' : 'text-text-muted')}>
                  {g.control ? `${describeWindow(g)} 可控制 · ${g.capabilities?.map((k) => caps?.find((c) => c.key === k)?.name ?? k).join('、') || '全部可写项'}` : '仅查看'}
                </span>
              </div>
            )
          })}
        </section>
      )}
      {error && <p role="alert" className="text-xs text-status-danger">{error}</p>}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-default pt-3">
        {confirm ? <Button size="sm" disabled={issuing} onClick={() => setConfirm(undefined)}>返回修改</Button> :
          <p className="text-xs text-text-secondary">{restricted ? `可见 ${grants.length} 台，允许控制 ${grants.filter((g) => g.control).length} 台` : '普通成员权限'}</p>}
        <Button variant="default" disabled={issuing} onClick={confirm ? () => void save() : preview}>
          {issuing ? '处理中…' : !confirm ? '核对授权' : visitor ? '生成一次性访客码' : '确认保存权限'}
        </Button>
      </div>
    </div>
  )
}
