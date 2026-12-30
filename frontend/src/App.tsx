import { Component, lazy, Suspense, useEffect, type ReactNode } from 'react'
import { Toaster } from 'sonner'
import { usePublicConfig } from './features/access/usePublicConfig.ts'
import { Button } from './components/ui/button.tsx'
import { TooltipProvider } from './components/ui/tooltip.tsx'
import { scopeOf, useSession } from './features/access/session.ts'
import { applyThemeToDocument, useThemeStore } from './lib/themeStore.ts'
import LoginPage from './pages/LoginPage.tsx'

const PlanPage = lazy(() => import('./pages/PlanPage.tsx'))
const DevicesPage = lazy(() => import('./pages/DevicesPage.tsx'))
const BindHouseholdPage = lazy(() => import('./pages/BindHouseholdPage.tsx'))
const WallPage = lazy(() => import('./pages/WallPage.tsx'))

function Connecting() {
  return (
    <main role="status" className="flex h-dvh flex-col items-center justify-center gap-3 bg-bg-app text-text-muted">
      <div className="h-8 w-8 animate-spin rounded-full border-2 border-border-strong border-t-accent" />
      <p className="text-sm">正在连接智能家居中枢…</p>
    </main>
  )
}

class WorkspaceBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() {
    if (!this.state.failed) return this.props.children
    return (
      <main role="alert" className="flex h-dvh flex-col items-center justify-center gap-3 px-6 text-center">
        <h1 className="font-semibold">暂时无法打开工作台</h1>
        <p className="text-sm text-text-muted">可能是网络异常或应用刚刚升级。重新加载后请先核对设备状态。</p>
        <Button onClick={() => window.location.reload()}>重新加载</Button>
      </main>
    )
  }
}

export default function App() {
  const wall = window.location.pathname === '/wall'
  const { user, phase, notice, revision, signedIn, signedOut, update, retry, checking } = useSession()
  const { config, changed, refresh } = usePublicConfig()
  useEffect(() => {
    const state = useThemeStore.getState()
    applyThemeToDocument(state.theme, state.overrides)
    void state.hydrateWallpaper()
  }, [])

  if (changed) return (
    <main role="alert" className="flex h-dvh flex-col items-center justify-center gap-4 px-6 text-center">
      <h1 className="font-semibold">服务版本已切换</h1>
      <p className="max-w-md text-sm text-text-secondary">当前页面已暂停操作。重新载入后请核对设备状态和运行进度，系统不会自动重发之前的指令。</p>
      <Button onClick={() => window.location.reload()}>重新载入并核对</Button>
    </main>
  )

  return (
    <TooltipProvider delayDuration={250}>
      <WorkspaceBoundary key={scopeOf(user) + ':' + revision}>
        <Suspense fallback={<Connecting />}>
          {phase === 'checking' ? <Connecting /> : phase === 'offline' ? (
            <main role="alert" className="flex h-dvh flex-col items-center justify-center gap-4 px-4">
              <p>{notice}</p>
              <Button disabled={checking} onClick={() => { void refresh(); void retry() }}>{checking ? '核验中…' : '重新连接'}</Button>
            </main>
          ) : wall && (config?.demo || (user?.householdId && !user.policy?.restricted)) ? (
            <WallPage demo={!!config?.demo} onSignedOut={user ? signedOut : undefined} />
          ) : !user ? (
            <LoginPage config={config} onSignedIn={signedIn} notice={notice ?? (wall ? '请登录后查看获准的大屏信息。' : null)} />
          ) : !user.householdId ? (
            <BindHouseholdPage user={user} onBound={signedIn} onSignedOut={signedOut} />
          ) : user.policy?.restricted ? (
            <DevicesPage user={user} onSignedOut={signedOut} />
          ) : (
            <PlanPage user={user} agentEnabled={config?.agentEnabled === true} onSignedOut={signedOut} onUserUpdated={update} />
          )}
        </Suspense>
      </WorkspaceBoundary>
      {/* 撤权或切换家庭立即卸载旧通知，避免退场动画把设备名带到登录页。 */}
      <Toaster key={revision} position="bottom-right" richColors closeButton />
    </TooltipProvider>
  )
}
