import { DoorOpen, KeyRound, LockKeyhole, LogOut, ShieldCheck, Trash2, UserRoundPlus } from 'lucide-react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import {
  leaveHome, listHouseholdMembers, logout, logoutAll, removeMember, transferHome,
  type HouseholdMember, type Item, type ItemType, type SessionUser,
} from '../../api/client.ts'
import { recheckAccess } from '../../api/sessionBoundary.ts'
import { Button } from '../../components/ui/button.tsx'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog.tsx'
import PanelSetup from './PanelSetup.tsx'
import PolicyEditor from './PolicyEditor.tsx'

type Props = {
  user: SessionUser
  items: Item[]
  types: ItemType[]
  onClose: () => void
  onSignedOut: () => void
}

type Action = 'lock' | 'leave' | 'logoutAll' | { remove: HouseholdMember } | { transfer: HouseholdMember }

/** 锁屏在服务器撤销成人会话。共享屏拥有独立、临时、按设备授权的身份。 */
export default function AccessDialog({ user, items, types, onClose, onSignedOut }: Props) {
  const admin = user.role === 'admin'
  const zone = user.timeZone || 'Asia/Shanghai'
  const [panel, setPanel] = useState(false)
  const [pending, setPending] = useState(false)
  const [members, setMembers] = useState<HouseholdMember[]>()
  const [refresh, setRefresh] = useState(0)
  const [subject, setSubject] = useState<HouseholdMember | 'visitor'>()
  const [action, setAction] = useState<Action>()
  const [error, setError] = useState('')
  useEffect(() => {
    if (!admin) return
    let cancelled = false
    setMembers(undefined)
    setError('')
    listHouseholdMembers().then((result) => {
      if (!cancelled) setMembers(result ?? [])
    }).catch((e) => {
      if (!cancelled) setError(e instanceof Error ? e.message : '无法读取成员')
    })
    return () => { cancelled = true }
  }, [admin, refresh])

  function reload() {
    setAction(undefined)
    setSubject(undefined)
    setPanel(false)
    setRefresh((v) => v + 1)
  }

  async function run() {
    if (!action || pending) return
    setPending(true)
    setError('')
    try {
      if (action === 'logoutAll') {
        await logoutAll()
        onSignedOut()
      } else if (action === 'lock') {
        await logout()
        onSignedOut()
      } else if (action === 'leave') {
        await leaveHome()
        // 服务端可能已经撤销了当前令牌。
        await logout().catch(() => {})
        onSignedOut()
      } else {
        if ('transfer' in action) {
          await transferHome(action.transfer.id)
          onSignedOut()
          return
        }
        await removeMember(action.remove.id)
        toast.success(action.remove.panel ? '已撤销此共享屏' : '已移除成员，旧绑定码与未使用的访客码已失效')
        recheckAccess()
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作未完成，请稍后重试。')
    } finally { setPending(false) }
  }

  const question = !action ? undefined : action === 'lock' ? '锁定此终端并退出当前账号？'
    : action === 'logoutAll' ? '让本账号在所有终端重新登录？'
      : action === 'leave' ? '退出家庭并停止接收该家庭的更新？'
        : 'transfer' in action ? `将家庭管理员移交给 ${action.transfer.displayName || action.transfer.username}（@${action.transfer.username}）？`
          : action.remove.panel ? `撤销 ${action.remove.displayName} 的查看和控制权？` : `移除 ${action.remove.displayName || action.remove.username} 并收回设备访问权限？`

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !pending) onClose() }}>
      <DialogContent className="flex max-h-[90dvh] w-[calc(100%-1.5rem)] max-w-2xl flex-col overflow-hidden p-4 sm:p-6">
        <DialogHeader>
          <DialogTitle>家庭成员与访问</DialogTitle>
          <DialogDescription>{user.householdName || '当前家庭'} · {zone}</DialogDescription>
        </DialogHeader>
        {panel && admin ? (
          <PanelSetup items={items} types={types} close={reload} pending={pending} setPending={setPending} signedOut={onSignedOut} />
        ) : subject && admin ? (
          <PolicyEditor member={subject === 'visitor' ? undefined : subject} zone={zone}
            items={items} types={types} onClose={() => setSubject(undefined)} onSaved={reload} />
        ) : action ? (
          <div className="space-y-4">
            <p className="break-words font-semibold">{question}</p>
            <p className="text-sm text-text-muted">
              {action === 'lock' ? '再次使用需要输入账号和口令。交给儿童或访客前，请用已设置限制的账号登录。'
                : action === 'logoutAll' ? '含当前浏览器。用于遗失手机、清理共用电脑上的登录状态。'
                  : typeof action !== 'string' && 'transfer' in action
                    ? '你将变为普通成员，新管理员将接管设备、成员和邀请权限。双方需重新登录，所有旧绑定码和未兑换的访客码失效。'
                    : typeof action !== 'string' && 'remove' in action && action.remove.panel ? '只撤销这块屏幕，家庭成员和其他屏幕不受影响。'
                      : '旧绑定码和未兑换的访客码都会失效。退出后需获取新的有效绑定码才能重新加入。'}
            </p>
            <div className="flex justify-end gap-2">
              <Button disabled={pending} onClick={() => { setAction(undefined); setError('') }}>取消</Button>
              <Button disabled={pending} variant="destructive" onClick={() => void run()}>{pending ? '处理中…' : '确认操作'}</Button>
            </div>
          </div>
        ) : (
          <div className="min-h-0 space-y-4 overflow-auto pr-1">
            {admin ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-semibold">当前成员{members && `（${members.length}）`}</span>
                  <Button variant="soft" size="sm" onClick={() => setSubject('visitor')}>
                    <UserRoundPlus className="h-4 w-4" />临时访客
                  </Button>
                </div>
                <p className="text-xs leading-relaxed text-text-muted">
                  家庭绑定码供长期成员加入。为儿童设置指定设备和时段，为保洁、来客或临时照护者生成一次性访客码。更换绑定码不会移除已加入的家人。
                </p>
                {!members && !error && <p role="status">正在读取成员…</p>}
                <ul className="divide-y divide-border-default rounded-md border border-border-default">
                  {(members ?? []).map((m) => (
                    <li key={m.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-3">
                      <div className="min-w-0 space-y-1">
                        <p className="break-all text-sm font-medium">{m.displayName || m.username} {!m.panel && <span className="text-xs text-text-muted">@{m.username}</span>}</p>
                        <p className="text-xs text-text-secondary">
                          {m.role === 'admin' ? '管理员' : m.policy?.restricted ? `指定设备 · ${m.policy.grants?.length ?? 0} 台` : '普通成员'}
                          {m.policy?.expiresAt && ` · ${new Date(m.policy.expiresAt).toLocaleString('zh-CN', { timeZone: zone })} 到期`}
                        </p>
                      </div>
                      {m.role === 'member' && m.id !== user.id && (
                        <div className="flex flex-wrap gap-2">
                          {!m.policy?.restricted && !m.policy?.expiresAt &&
                            <Button variant="outline" size="sm" onClick={() => setAction({ transfer: m })} aria-label={`移交给 ${m.displayName || m.username}`}>移交管理</Button>}
                          {!m.panel && <Button size="sm" onClick={() => setSubject(m)} aria-label={`设置 ${m.displayName || m.username} 权限`}><ShieldCheck className="h-4 w-4" />设置权限</Button>}
                          <Button size="sm" variant="ghost" className="text-status-danger" onClick={() => setAction({ remove: m })} aria-label={`移除 ${m.displayName || m.username}`}>
                            <Trash2 className="h-4 w-4" />移除
                          </Button>
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <div className="space-y-1 rounded-md bg-bg-subtle p-3 text-sm">
                <p className="font-semibold">{user.displayName || user.username}</p>
                <p>{user.policy?.restricted ? '仅可访问管理员指定的设备。' : '普通成员可使用共享设备。'} 门锁、插座和未分配设备需管理员操作。</p>
                {user.policy?.expiresAt && <p>授权至 {new Date(user.policy.expiresAt).toLocaleString('zh-CN', { timeZone: zone })}</p>}
              </div>
            )}
            <div className="space-y-2 border-t border-border-default pt-4">
              <h3 className="flex items-center gap-2 text-sm font-semibold"><KeyRound className="h-4 w-4" />共享终端与账号安全</h3>
              <p className="text-xs leading-relaxed text-text-secondary">离开平板前锁定终端，成人账号需要重新登录。请勿将管理员口令保存在共享设备上。</p>
              <div className="flex flex-wrap gap-2">
                {admin && <Button variant="soft" size="sm" onClick={() => setPanel(true)}>儿童与来客屏</Button>}
                <Button size="sm" onClick={() => setAction('lock')}><LockKeyhole className="h-4 w-4" />锁定此终端</Button>
                <Button size="sm" onClick={() => setAction('logoutAll')}><LogOut className="h-4 w-4" />退出所有终端</Button>
                {!admin && <Button size="sm" variant="ghost" className="text-status-danger" onClick={() => setAction('leave')}><DoorOpen className="h-4 w-4" />退出家庭</Button>}
              </div>
            </div>
          </div>
        )}
        {error && <div role="alert" className="mt-2 text-xs text-status-danger">{error}
          {!action && admin && <Button size="xs" className="ml-2" onClick={reload}>重新读取</Button>}
        </div>}
      </DialogContent>
    </Dialog>
  )
}
