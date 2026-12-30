import {
  Check,
  ChevronDown,
  Copy,
  FileSpreadsheet,
  Home,
  KeyRound,
  Keyboard,
  LogOut,
  Monitor,
  PanelLeft,
  PanelRight,
  PencilRuler,
  RefreshCw,
  ScrollText,
  Settings2,
  Shield,
  SlidersHorizontal,
  User,
  Users,
  Wifi,
  WifiOff,
} from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { ApiError, rotateInviteToken, type SessionUser } from '../../api/client.ts'
import { cn } from '../../lib/utils.ts'
import { Badge } from '../ui/badge.tsx'
import { Button } from '../ui/button.tsx'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover.tsx'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip.tsx'
import SimEnvPopover from './SimEnvPopover.tsx'
import { AgentTrigger } from '../../features/agent/AgentProvider.tsx'
import ThemeCustomizerPopover from './ThemeCustomizerPopover.tsx'

export type WorkspaceMode = 'control' | 'edit'

type Props = {
  user: SessionUser
  familyTools: React.ReactNode
  mode: WorkspaceMode
  onModeChange: (mode: WorkspaceMode) => void
  liveConnected: boolean
  loading: boolean
  roomCount: number
  deviceCount: number
  leftOpen: boolean
  rightOpen: boolean
  onToggleLeft: () => void
  onToggleRight: () => void
  onOpenMembers: () => void
  onOpenTypes: () => void
  onOpenLogs: () => void
  onOpenImportExport: () => void
  onOpenShortcuts: () => void
  onLogout: () => void
  onUserUpdated?: (user: SessionUser) => void
}

/**
 * 52px 三段式顶栏：
 * 左：侧栏开关 + 品牌与状态 + WS 实时灯
 * 中：「运行控制 / 户型编辑」双模式切换胶囊（member 隐藏）
 * 右：仿真环境 Popover + 用户菜单（含角色徽章、家庭绑定码复制/刷新、切换账号）
 */
export default function AppHeader({
  user,
  familyTools,
  mode,
  onModeChange,
  liveConnected,
  loading,
  roomCount,
  deviceCount,
  leftOpen,
  rightOpen,
  onToggleLeft,
  onToggleRight,
  onOpenMembers,
  onOpenTypes,
  onOpenLogs,
  onOpenImportExport,
  onOpenShortcuts,
  onLogout,
  onUserUpdated,
}: Props) {
  const isAdmin = user.role === 'admin'
  const synced = liveConnected && !loading
  const [menuOpen, setMenuOpen] = useState(false)
  const [revealToken, setRevealToken] = useState(false)
  const [copiedToken, setCopiedToken] = useState(false)
  const [rotatingToken, setRotatingToken] = useState(false)

  async function handleCopyToken() {
    if (!user.inviteToken) return
    try {
      await navigator.clipboard.writeText(user.inviteToken)
      setCopiedToken(true)
      toast.success('已复制家庭绑定码，可发给普通成员绑定家庭')
      window.setTimeout(() => setCopiedToken(false), 2000)
    } catch {
      toast.error('复制失败，请手动选中复制')
    }
  }

  async function handleRotateToken() {
    if (rotatingToken) return
    setRotatingToken(true)
    try {
      const res = await rotateInviteToken()
      onUserUpdated?.({ ...user, inviteToken: res.inviteToken })
      toast.success('已刷新家庭绑定码。已加入的成员不受影响。')
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : '刷新绑定码失败')
    } finally {
      setRotatingToken(false)
    }
  }

  return (
    <header className="z-30 flex min-h-[52px] shrink-0 flex-wrap items-center justify-between gap-1 border-b border-border-default bg-bg-surface px-2 py-1.5 md:flex-nowrap md:gap-3 md:px-3">
      {/* 左段：品牌 + 左侧栏开关 + 实时连接灯 */}
      <div className="flex min-w-0 items-center gap-0.5 sm:gap-2">
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant={leftOpen ? 'soft' : 'ghost'}
              size="icon"
              onClick={onToggleLeft}
              aria-label="切换左侧栏"
            >
              <PanelLeft className="h-4 w-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>切换左侧栏（快捷键 [ ）</TooltipContent>
        </Tooltip>

        <div className="hidden items-center gap-2 lg:flex">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-sm)] bg-accent-soft text-accent">
            <Home className="h-4 w-4" />
          </div>
          <div className="min-w-0 leading-tight">
            <h1 className="truncate text-sm font-semibold text-text-primary">
              {user.householdName || '智能家居中枢'}
            </h1>
            <p className="hidden truncate text-[11px] text-text-muted sm:block">
              {loading ? '读取户型中…' : `${roomCount} 间房 · ${deviceCount} 台设备`}
            </p>
          </div>
        </div>

        <Tooltip>
          <TooltipTrigger asChild>
            <span
              className={cn(
                'inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 sm:ml-1 sm:px-2 text-[11px] font-medium',
                synced
                  ? 'bg-status-success-soft text-status-success'
                  : 'bg-status-danger-soft text-status-danger',
              )}
            >
              {synced ? <Wifi className="h-3 w-3" /> : <WifiOff className="h-3 w-3" />}
              <span role="status" className="text-[11px] max-[380px]:sr-only">{loading ? '同步中' : synced ? '实时同步' : '待同步'}</span>
            </span>
          </TooltipTrigger>
          <TooltipContent>
            {loading ? '正在加载户型与设备清单' : synced
              ? '已取得当前家庭设备的状态快照'
              : '实时通道已断开，正在自动重连并同步快照'}
          </TooltipContent>
        </Tooltip>
      </div>

      {/* 中段：顶层双模式切换（仅管理员可见；member 默认锁定运行控制） */}
      {isAdmin ? (
        <nav
          aria-label="工作模式切换"
          className="inline-flex shrink-0 items-center whitespace-nowrap rounded-full border border-border-default bg-bg-subtle p-0.5 max-sm:order-last max-sm:mx-auto max-sm:w-full max-sm:justify-center max-sm:[&>button]:flex-1 max-sm:[&>button]:justify-center"
        >
          <button
            type="button"
            onClick={() => onModeChange('control')}
            className={cn(
              'inline-flex cursor-pointer items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-all',
              mode === 'control'
                ? 'bg-bg-surface text-accent shadow-[var(--shadow-sm)]'
                : 'text-text-muted hover:text-text-primary',
            )}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            <span>运行控制</span>
          </button>
          <button
            type="button"
            onClick={() => onModeChange('edit')}
            className={cn(
              'inline-flex cursor-pointer items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-all',
              mode === 'edit'
                ? 'bg-bg-surface text-accent shadow-[var(--shadow-sm)]'
                : 'text-text-muted hover:text-text-primary',
            )}
          >
            <PencilRuler className="h-3.5 w-3.5" />
            <span>户型编辑</span>
          </button>
        </nav>
      ) : (
        <div className="hidden sm:block">
          <Badge variant="secondary">家庭控制视图</Badge>
        </div>
      )}

      {/* 右段：仿真环境 Popover + 操作日志 + 管理员类型管理（编辑态） + 用户菜单 + 右侧栏开关 */}
      <div className="flex shrink-0 items-center gap-0 sm:gap-1.5">
        {familyTools}
        <AgentTrigger />
        <SimEnvPopover isAdmin={isAdmin} />

        <Tooltip>
          <TooltipTrigger asChild>
            <Button variant="ghost" size="icon" onClick={onOpenLogs} aria-label="查看操作日志">
              <ScrollText className="h-4 w-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>查看操作与命令日志</TooltipContent>
        </Tooltip>

        {isAdmin && mode === 'edit' ? (
          <Button variant="outline" size="sm" onClick={onOpenTypes} className="hidden md:inline-flex">
            <Settings2 className="h-3.5 w-3.5" />
            <span>类型管理</span>
          </Button>
        ) : null}

        <ThemeCustomizerPopover />

        <Popover open={menuOpen} onOpenChange={(open) => { setMenuOpen(open); setRevealToken(false) }}>
          <PopoverTrigger asChild>
            <Button variant="ghost" size="sm" aria-label="用户菜单" className="gap-1.5 px-1 sm:px-2">
              <span className="flex h-6 w-6 items-center justify-center rounded-full bg-accent-soft text-accent">
                {isAdmin ? <Shield className="h-3.5 w-3.5" /> : <User className="h-3.5 w-3.5" />}
              </span>
              <span className="hidden max-w-[84px] truncate text-xs font-medium text-text-primary lg:inline">
                {user.displayName || user.username}
              </span>
              <ChevronDown className="h-3.5 w-3.5 text-text-muted" />
            </Button>
          </PopoverTrigger>
          <PopoverContent className="max-h-[85dvh] w-64 max-w-[92vw] overflow-y-auto p-2">
            <div className="mb-2 border-b border-border-default px-2.5 pb-2.5 pt-1">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-sm font-semibold text-text-primary">
                  {user.displayName || user.username}
                </span>
                <Badge variant={isAdmin ? 'accent' : 'default'}>
                  {isAdmin ? '管理员' : '家庭成员'}
                </Badge>
              </div>
              <p className="mt-0.5 text-[11px] text-text-muted">
                @{user.username}
                {user.householdName ? ` · ${user.householdName}` : ''}
              </p>

              {isAdmin && user.inviteToken ? (
                <div className="mt-2.5 rounded-[var(--radius-sm)] border border-border-default bg-bg-subtle p-2">
                  <div className="flex items-center justify-between gap-1 text-[11px] text-text-muted">
                    <span className="inline-flex items-center gap-1 font-medium">
                      <KeyRound className="h-3 w-3 text-accent" />
                      家庭绑定码
                    </span>
                    <button
                      type="button"
                      onClick={handleRotateToken}
                      disabled={rotatingToken}
                      className="inline-flex cursor-pointer items-center gap-0.5 text-[10px] text-accent hover:underline disabled:opacity-50"
                      title="重新生成家庭绑定码（旧码立即失效）"
                    >
                      <RefreshCw className={cn('h-2.5 w-2.5', rotatingToken && 'animate-spin')} />
                      刷新
                    </button>
                  </div>
                  <div className="mt-1 flex items-center justify-between gap-1.5">
                    <button type="button" className="min-w-0 cursor-pointer truncate text-xs font-semibold text-accent"
                      onClick={() => setRevealToken((v) => !v)} aria-label={revealToken ? '隐藏家庭绑定码' : '查看家庭绑定码'}>
                      {revealToken ? <code className="select-all">{user.inviteToken}</code> : '查看绑定码'}
                    </button>
                    <button
                      type="button"
                      onClick={handleCopyToken}
                      className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded bg-bg-surface px-1.5 py-0.5 text-[11px] text-text-secondary hover:text-accent"
                    >
                      {copiedToken ? <Check className="h-3 w-3 text-status-success" /> : <Copy className="h-3 w-3" />}
                      {copiedToken ? '已复制' : '复制'}
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
            <div className="flex flex-col gap-0.5">
              <button type="button" onClick={() => { setMenuOpen(false); setRevealToken(false); onOpenMembers() }}
                className="flex w-full cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-2 text-left text-xs font-medium text-accent hover:bg-accent-soft">
                <Users className="h-3.5 w-3.5" />家庭成员与访问
              </button>
              {isAdmin ? (
                <>
                  <button
                    type="button"
                    onClick={onOpenTypes}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-xs text-text-secondary hover:bg-bg-subtle hover:text-text-primary"
                  >
                    <Settings2 className="h-3.5 w-3.5" />
                    设备/家具类型管理
                  </button>
                  <button
                    type="button"
                    onClick={onOpenImportExport}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-xs text-text-secondary hover:bg-bg-subtle hover:text-text-primary"
                  >
                    <FileSpreadsheet className="h-3.5 w-3.5" />
                    物品批量导入 / 导出
                  </button>
                </>
              ) : null}
              <a
                href="/wall"
                target="_blank"
                rel="noreferrer"
                className="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-xs text-text-secondary hover:bg-bg-subtle hover:text-text-primary"
              >
                <Monitor className="h-3.5 w-3.5" />
                只读挂墙屏 (/wall)
              </a>
              <button
                type="button"
                onClick={onOpenShortcuts}
                className="flex w-full cursor-pointer items-center justify-between rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-xs text-text-secondary hover:bg-bg-subtle hover:text-text-primary"
              >
                <span className="inline-flex items-center gap-2">
                  <Keyboard className="h-3.5 w-3.5" />
                  快捷键速查
                </span>
                <kbd className="rounded bg-bg-subtle px-1.5 py-0.5 font-mono text-[10px] text-text-muted">?</kbd>
              </button>
              <button
                type="button"
                onClick={onLogout}
                className="flex w-full cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-xs text-status-danger hover:bg-status-danger-soft"
              >
                <LogOut className="h-3.5 w-3.5" />
                切换账号 / 退出登录
              </button>
            </div>
          </PopoverContent>
        </Popover>

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant={rightOpen ? 'soft' : 'ghost'}
              size="icon"
              onClick={onToggleRight}
              aria-label="切换右侧面板"
            >
              <PanelRight className="h-4 w-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>切换右侧面板（快捷键 ] ）</TooltipContent>
        </Tooltip>
      </div>
    </header>
  )
}
