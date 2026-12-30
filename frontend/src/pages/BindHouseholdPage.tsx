import { AlertCircle, Home, KeyRound, Loader2, LogOut } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { toast } from 'sonner'
import { ApiError, bindHousehold, logout, type SessionUser } from '../api/client.ts'
import { Badge } from '../components/ui/badge.tsx'
import { Button } from '../components/ui/button.tsx'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card.tsx'
import { Input } from '../components/ui/input.tsx'
import { Label } from '../components/ui/label.tsx'

type Props = {
  user: SessionUser
  onBound: (user: SessionUser) => void
  onSignedOut: () => void
}

/**
 * 普通成员绑定家庭门禁页：
 * 未绑定任何家庭组的普通成员无法进入主界面，必须输入管理员生成的家庭绑定码完成加入。
 */
export default function BindHouseholdPage({ user, onBound, onSignedOut }: Props) {
  const [token, setToken] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [leaving, setLeaving] = useState(false)
  const [submitting, setSubmitting] = useState(false)

  async function onSubmit(e: FormEvent) {
    e.preventDefault()
    if (leaving || submitting) return
    const trimmed = token.trim()
    if (!trimmed) {
      setError('请输入管理员提供的家庭绑定码')
      return
    }
    setError(null)
    setSubmitting(true)
    try {
      const updated = await bindHousehold(trimmed)
      toast.success(`已成功加入「${updated.householdName || '家庭组'}」`)
      onBound(updated)
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message)
      } else {
        setError('网络异常，请稍后重试')
      }
    } finally {
      setSubmitting(false)
    }
  }

  async function handleSwitchAccount() {
    if (leaving || submitting) return
    setLeaving(true)
    try {
      await logout()
      onSignedOut()
    } catch {
      setError('退出未确认，请检查网络后重试。在共享终端上请先锁定系统。')
    } finally { setLeaving(false) }
  }

  return (
    <main className="relative flex min-h-dvh items-center justify-center overflow-hidden bg-bg-app px-4 py-8">
      <div
        aria-hidden
        className="pointer-events-none absolute -top-32 left-1/2 h-96 w-[36rem] -translate-x-1/2 rounded-full bg-accent/10 blur-3xl"
      />

      <Card className="relative w-full max-w-md border-border-default/90 shadow-[var(--shadow-lg)]">
        <CardHeader className="space-y-3 pb-4">
          <div className="flex items-center justify-between">
            <div className="flex h-10 w-10 items-center justify-center rounded-[var(--radius-md)] bg-accent-soft text-accent">
              <Home className="h-5 w-5" />
            </div>
            <Badge variant="default">普通成员 · 待绑定家庭</Badge>
          </div>
          <div>
            <CardTitle className="text-xl">绑定家庭组</CardTitle>
            <CardDescription className="mt-1 text-sm">
              你好，{user.displayName || user.username}（@{user.username}）。请输入管理员提供的家庭绑定码或一次性访客码。加入后仅可访问对你开放的设备。
            </CardDescription>
          </div>
        </CardHeader>

        <CardContent className="space-y-5">
          <form onSubmit={onSubmit} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="bind-invite-token">家庭绑定码或访客码</Label>
              <div className="relative">
                <KeyRound className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-muted" />
                <Input
                  id="bind-invite-token"
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  placeholder="输入管理员提供的绑定码"
                  type="password"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  autoFocus
                  required
                  className="pl-9 font-mono tracking-wider"
                />
              </div>
              <p className="text-[11px] text-text-muted">
                请向家庭管理员索取绑定码（管理员可在右上角用户菜单中一键复制）。
              </p>
            </div>

            {error && (
              <div
                role="alert"
                className="flex items-center gap-2 rounded-[var(--radius-sm)] border border-status-danger/25 bg-status-danger-soft px-3 py-2 text-xs text-status-danger"
              >
                <AlertCircle className="h-4 w-4 shrink-0" />
                <span>{error}</span>
              </div>
            )}

            <Button type="submit" variant="default" size="lg" className="w-full" disabled={submitting || leaving}>
              {submitting ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  正在验证并绑定…
                </>
              ) : (
                '验证绑定码并进入系统'
              )}
            </Button>
          </form>

          <div className="border-t border-border-default pt-4">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="w-full"
              disabled={submitting || leaving}
              onClick={handleSwitchAccount}
            >
              <LogOut className="h-3.5 w-3.5" />
              <span>切换账号 / 退出登录</span>
            </Button>
          </div>
        </CardContent>
      </Card>
    </main>
  )
}
