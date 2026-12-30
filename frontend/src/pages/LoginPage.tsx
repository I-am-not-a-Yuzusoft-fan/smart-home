import { AlertCircle, Home, KeyRound, Loader2, Shield, User, UserPlus } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { toast } from 'sonner'
import { ApiError, getMe, login, register, request, type PublicConfig, type SessionUser } from '../api/client.ts'
import { Badge } from '../components/ui/badge.tsx'
import { Button } from '../components/ui/button.tsx'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card.tsx'
import { Input } from '../components/ui/input.tsx'
import { Label } from '../components/ui/label.tsx'
import { cn } from '../lib/utils.ts'

type Props = {
  onSignedIn: (user: SessionUser) => void
  notice: string | null
  config?: PublicConfig
}

type AuthTab = 'login' | 'register'

/**
 * 登录 / 注册页：
 * - 登录：支持输入任意家庭账号，并提供默认演示家庭（zhang / li）一键填入；
 * - 注册：可选管理员（自动建新家庭并生成绑定码）或普通成员（注册后需先绑定家庭码）。
 */
export default function LoginPage({ onSignedIn, notice, config }: Props) {
  const [tab, setTab] = useState<AuthTab>('login')
  const [panelCode, setPanelCode] = useState('')
  const [pairError, setPairError] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [role, setRole] = useState<'admin' | 'member'>('admin')
  const [groupCode, setGroupCode] = useState('')
  const [householdName, setHouseholdName] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  async function onSubmit(e: FormEvent) {
    e.preventDefault()
    setError(null)
    if (tab === 'register' && new TextEncoder().encode(password).length < (config?.demo ? 6 : 10)) {
      setError(config?.demo ? '登录口令至少 6 字节。' : '请设置至少 10 字节的口令，例如 10 个英文字母或数字。')
      return
    }
    setSubmitting(true)
    try {
      if (tab === 'login') {
        const me = await login(username.trim(), password)
        toast.success(`欢迎回来，${me.displayName || me.username}`)
        onSignedIn(me)
      } else {
        const me = await register({
          username: username.trim(),
          password,
          displayName: displayName.trim() || undefined,
          role,
          groupCode: role === 'admin' && config?.registrationCodeRequired !== false ? groupCode.trim() || undefined : undefined,
          householdName: role === 'admin' ? householdName.trim() || undefined : undefined,
        })
        if (role === 'admin') {
          toast.success('家庭已创建。在成员管理中邀请其他家人加入。')
        } else {
          toast.success('普通成员账号已创建，请先输入家庭绑定码加入家庭')
        }
        onSignedIn(me)
      }
    } catch (err) {
      if (err instanceof ApiError) {
        setError(tab === 'login' && err.status === 401 ? '用户名或口令错误' : err.message)
      } else {
        setError('网络异常，请稍后重试')
      }
    } finally {
      setSubmitting(false)
    }
  }

  async function pair(e: FormEvent) {
    e.preventDefault()
    if (submitting) return
    setPairError('')
    setSubmitting(true)
    try {
      await request('/api/auth/panel', { method: 'POST', body: JSON.stringify({ code: panelCode.trim() }), signal: AbortSignal.timeout(10_000) })
      const panel = await getMe()
      if (!panel.panel) throw new Error('登录身份已变化，请刷新核对。')
      onSignedIn(panel)
    } catch (e) {
      setPairError(e instanceof ApiError ? e.message : '配对结果未知，请刷新核对。配对码只可使用一次。')
    } finally {
      setPanelCode('')
      setSubmitting(false)
    }
  }

  function fillDemo(user: string, pass: string) {
    setTab('login')
    setUsername(user)
    setPassword(pass)
    setError(null)
  }

  return (
    <main className="relative flex min-h-dvh items-center justify-center overflow-hidden bg-bg-app px-4 py-8">
      {/* 柔和环境光晕背景 */}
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
            <Badge variant="accent">{config?.demo ? '演示家庭' : '智能家居中枢'}{config?.channel === 'latest' ? ' · 体验版' : config ? ' · 稳定版' : ''}</Badge>
          </div>
          <div>
            <CardTitle className="text-xl">{tab === 'login' ? '欢迎登录' : '注册新账号'}</CardTitle>
            <CardDescription className="mt-1 text-sm">
              {tab === 'login'
                ? '使用家庭账号登录，进入所属家庭的平面图与设备控制'
                : '新建家庭需管理员账号。加入现有家庭请选择普通成员。'}
            </CardDescription>
          </div>

          <div className="grid grid-cols-2 rounded-[var(--radius-md)] border border-border-default bg-bg-subtle p-0.5">
            <button
              type="button"
              onClick={() => {
                setTab('login')
                setError(null)
              }}
              className={cn(
                'cursor-pointer rounded-[var(--radius-sm)] py-1.5 text-xs font-medium transition-all',
                tab === 'login'
                  ? 'bg-bg-surface text-accent shadow-[var(--shadow-sm)]'
                  : 'text-text-muted hover:text-text-primary',
              )}
            >
              账号登录
            </button>
            <button
              type="button"
              onClick={() => {
                setTab('register')
                setError(null)
              }}
              className={cn(
                'cursor-pointer rounded-[var(--radius-sm)] py-1.5 text-xs font-medium transition-all',
                tab === 'register'
                  ? 'bg-bg-surface text-accent shadow-[var(--shadow-sm)]'
                  : 'text-text-muted hover:text-text-primary',
              )}
            >
              注册账号
            </button>
          </div>
        </CardHeader>

        <CardContent className="space-y-5">
          {notice && (
            <div
              role="status"
              className="flex items-start gap-2 rounded-[var(--radius-sm)] border border-status-warning/30 bg-status-warning-soft px-3 py-2.5 text-xs text-status-warning"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{notice}</span>
            </div>
          )}

          <form onSubmit={onSubmit} className="space-y-4">
            {tab === 'register' && (
              <div className="space-y-1.5">
                <Label>账号类型</Label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setRole('admin')}
                    className={cn(
                      'flex cursor-pointer flex-col items-start gap-1 rounded-[var(--radius-md)] border p-2.5 text-left transition-all',
                      role === 'admin'
                        ? 'border-accent bg-accent-soft/60 text-text-primary'
                        : 'border-border-default bg-bg-surface text-text-secondary hover:border-border-strong',
                    )}
                  >
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold">
                      <Shield className="h-3.5 w-3.5 text-accent" />
                      管理员账号
                    </span>
                    <span className="text-[11px] text-text-muted">创建独立家庭并生成绑定码</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setRole('member')}
                    className={cn(
                      'flex cursor-pointer flex-col items-start gap-1 rounded-[var(--radius-md)] border p-2.5 text-left transition-all',
                      role === 'member'
                        ? 'border-accent bg-accent-soft/60 text-text-primary'
                        : 'border-border-default bg-bg-surface text-text-secondary hover:border-border-strong',
                    )}
                  >
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold">
                      <User className="h-3.5 w-3.5 text-accent" />
                      普通成员
                    </span>
                    <span className="text-[11px] text-text-muted">凭绑定码加入已有家庭</span>
                  </button>
                </div>
              </div>
            )}

            <div className="space-y-1.5">
              <Label htmlFor="login-username">用户名</Label>
              <div className="relative">
                <User className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-muted" />
                <Input
                  id="login-username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  autoComplete="username"
                  placeholder={tab === 'register' ? '2-32 位字母、数字、下划线' : '请输入家庭账号'}
                  required
                  className="pl-9"
                />
              </div>
            </div>

            {tab === 'register' && (
              <div className="space-y-1.5">
                <Label htmlFor="register-display-name">昵称（可选）</Label>
                <Input
                  id="register-display-name"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="例如：张先生 / 小李"
                />
              </div>
            )}

            {tab === 'register' && role === 'admin' && (
              <div className="space-y-1.5">
                <Label htmlFor="register-household-name">家庭名称（可选）</Label>
                <Input
                  id="register-household-name"
                  value={householdName}
                  onChange={(e) => setHouseholdName(e.target.value)}
                  placeholder="例如：温馨小家（留空自动命名）"
                />
              </div>
            )}

            {tab === 'register' && role === 'admin' && config?.registrationCodeRequired !== false && (
              <div className="space-y-1.5">
                <Label htmlFor="group-code">部署组注册码</Label>
                <Input
                  id="group-code"
                  type="password"
                  value={groupCode}
                  onChange={(event) => setGroupCode(event.target.value)}
                  placeholder="向部署者索取建家注册码"
                  autoComplete="off"
                  required={config?.registrationCodeRequired}
                />
                <p className="text-xs text-text-muted">已有家庭绑定码或访客码？请改选普通成员，登录后再加入。</p>
              </div>
            )}

            <div className="space-y-1.5">
              <Label htmlFor="login-password">口令</Label>
              <div className="relative">
                <KeyRound className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-muted" />
                <Input
                  id="login-password"
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete={tab === 'login' ? 'current-password' : 'new-password'}
                  placeholder={tab === 'register' ? (config?.demo ? '至少 6 字节' : '至少 10 字节') : '请输入登录口令'}
                  required
                  className="pl-9"
                />
              </div>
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

            <Button type="submit" variant="default" size="lg" className="w-full" disabled={submitting}>
              {submitting ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  {tab === 'login' ? '登录中…' : '正在创建账号…'}
                </>
              ) : tab === 'login' ? (
                '进入智能家居工作台'
              ) : (
                <>
                  <UserPlus className="h-4 w-4" />
                  {role === 'admin' ? '创建管理员账号并建家' : '创建普通成员账号'}
                </>
              )}
            </Button>
          </form>

          {tab === 'login' && <details className="text-sm text-text-secondary">
            <summary className="cursor-pointer text-center text-accent">配对来客屏</summary>
            <form onSubmit={pair} className="mt-3 space-y-2 rounded-md bg-bg-subtle p-3">
              <Label htmlFor="panel-code">一次性配对码</Label>
              <Input id="panel-code" required autoComplete="off" maxLength={24} spellCheck={false} autoCapitalize="characters"
                value={panelCode} onChange={(event) => setPanelCode(event.target.value)} placeholder="请向家庭管理员索取 16 位代码" />
              {pairError && <p role="alert" className="text-xs text-status-danger">{pairError}</p>}
              <Button disabled={submitting} type="submit" variant="outline" className="w-full">配对并查看灯光</Button>
            </form>
          </details>}
          {config?.demo && <div className="space-y-2 border-t border-border-default pt-4">
            <p className="text-xs font-medium text-text-muted">默认演示家庭账号（点击一键填入）</p>
            <div className="grid grid-cols-2 gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => fillDemo('zhang', 'demo1234')}
                className="justify-start"
              >
                <Shield className="h-3.5 w-3.5 text-accent" />
                <span>管理员 (zhang)</span>
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => fillDemo('li', 'demo1234')}
                className="justify-start"
              >
                <User className="h-3.5 w-3.5 text-text-muted" />
                <span>家庭成员 (li)</span>
              </Button>
            </div>
            <div className="pt-1 text-center">
              <a href="/wall" className="text-xs text-accent hover:underline">
                免登录进入只读挂墙大屏 (/wall) →
              </a>
            </div>
          </div>}
          {config?.version && <p className="truncate text-center text-[11px] text-text-muted" title={config.version}>服务版本 {config.version}</p>}
        </CardContent>
      </Card>
    </main>
  )
}
