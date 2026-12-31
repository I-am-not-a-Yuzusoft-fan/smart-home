import { useCallback, useEffect, useReducer, useRef, useState } from 'react'
import { Sparkles } from 'lucide-react'
import { toast } from 'sonner'
import { useThemeStore } from '../../lib/themeStore.ts'
import { useLiveStore } from '../../store/liveState.ts'
import { clearCubism, loadCubism, type CubismPack } from './cubismPack.ts'
import { Popover, PopoverTrigger } from '../../components/ui/popover.tsx'
import ButlerPanel from './ButlerPanel.tsx'
import { mascotLayout } from './layout.ts'
import { useAssistantScope } from '../agent/AgentProvider.tsx'
import { createInitialMascotState, homeNotice, reduceMascot, type MascotEvent } from './director.ts'
import { MascotRenderer } from './MascotRenderers.tsx'
import { clearSakuraPack, importSakuraFolder, loadSakuraPack, revokeSakuraPack, type LoadedSakuraPack } from './sakuraImport.ts'

/**
 * 看板娘悬浮层：
 * 1. 受 themeStore.mascotVisible 开关控制，关闭后完全卸载零占位。
 * 2. 只读订阅 useLiveStore 的连接状态与场景运行 note，驱动情绪与气泡（绝不反向写状态）。
 * 3. 外层容器 pointer-events-none，绝不阻挡户型画布拖拽与点选。
 */
export default function MascotLayer({ userId, storageScope, restricted, reserveRight, onInspect }: {
  userId?: string
  storageScope?: string
  restricted?: boolean
  reserveRight?: boolean
  onInspect?: (id: string) => void
}) {
  const mascotVisible = useThemeStore((s) => s.mascotVisible)
  const due = useAssistantScope()?.tick?.due ?? 0
  const mascotRenderer = useThemeStore((s) => s.mascotRenderer)
  const [cubism, setCubism] = useState<CubismPack | null>()
  const live2d = mascotRenderer === 'live2d'
  useEffect(() => {
    let active = true
    void loadCubism().catch(() => null).then(pack => {
      if (active) setCubism(prev => prev === undefined ? pack : prev)
    })
    return () => { active = false }
  }, [])
  // 每次加载从右下角开始，不把拖动位置写入角色或模型缓存。
  const [position, setPosition] = useState<{ x: number; y: number } | null>(null)
  const [viewport, setViewport] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }))
  // 宽屏为设备详情和卡片留出空间。窄屏抽屉位于浮层上方，防止覆盖开关。
  const defaultSpot = mascotLayout(viewport, live2d, null).avatar
  const reserve = reserveRight && viewport.width >= 1280
  const layout = mascotLayout(viewport, live2d, position ?? (reserve
    ? { x: defaultSpot.left - 320, y: defaultSpot.top - 56 } : null))
  const drag = useRef<{ x: number; y: number; moved: boolean } | null>(null)
  useEffect(() => {
    const resize = () => setViewport({ width: window.innerWidth, height: window.innerHeight })
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])

  const [panelOpen, setPanelOpen] = useState(false)
  const [pack, setPack] = useState<LoadedSakuraPack | null>(null)
  const [mascot, dispatch] = useReducer(reduceMascot, undefined, createInitialMascotState)

  const bubbleTimerRef = useRef<number | null>(null)
  const idleTimerRef = useRef<number | null>(null)
  const prevConnectedRef = useRef<boolean | null>(null)
  const seenNoteRef = useRef<string>('')

  const emit = useCallback((ev: MascotEvent) => {
    dispatch(ev)
    if (ev.type === 'BUTLER_FINISHED') return
    if (bubbleTimerRef.current) window.clearTimeout(bubbleTimerRef.current)
    if (idleTimerRef.current) window.clearTimeout(idleTimerRef.current)
    if (ev.type !== 'CLEAR_BUBBLE' && ev.type !== 'RESET_IDLE' && ev.type !== 'BUTLER_THINKING') {
      bubbleTimerRef.current = window.setTimeout(() => dispatch({ type: 'CLEAR_BUBBLE' }), 6500)
      idleTimerRef.current = window.setTimeout(() => dispatch({ type: 'RESET_IDLE' }), 10000)
    }
  }, [])

  // 加载用户导入的本地 sakura/ 立绘包（若无则使用内置原创 SVG），卸载/切换时释放 blob URL
  const packRef = useRef<LoadedSakuraPack | null>(null)
  useEffect(() => {
    packRef.current = pack
  }, [pack])

  useEffect(() => {
    if (!mascotVisible) {
      setPack((prev) => {
        revokeSakuraPack(prev)
        return null
      })
      return
    }
    let active = true
    void loadSakuraPack().then((loaded) => {
      if (!active) {
        revokeSakuraPack(loaded)
        return
      }
      setPack((prev) => {
        revokeSakuraPack(prev)
        return loaded
      })
    })
    return () => {
      active = false
    }
  }, [mascotVisible])

  useEffect(() => {
    return () => {
      revokeSakuraPack(packRef.current)
    }
  }, [])

  // 只读订阅 WS 连接状态
  const connected = useLiveStore((s) => s.connected)
  useEffect(() => {
    if (!mascotVisible) return
    if (prevConnectedRef.current === null) {
      prevConnectedRef.current = connected
      return
    }
    if (prevConnectedRef.current && !connected) {
      emit({ type: 'WS_DISCONNECTED' })
    } else if (!prevConnectedRef.current && connected) {
      emit({ type: 'WS_RECONNECTED' })
    }
    prevConnectedRef.current = connected
  }, [connected, mascotVisible, emit])

  useEffect(() => {
    if (!mascotVisible) return
    return useLiveStore.subscribe((next, prev) => {
      const change = next.lastChange
      if (change && change !== prev.lastChange) {
        const { itemId, capabilityKey, value } = change
        const event = homeNotice(capabilityKey, value, prev.states[`${itemId}:${capabilityKey}`]?.value)
        if (event) emit(event)
      }
      const id = next.latestRunId
      if (!id || next.runStatuses[id] === prev.runStatuses[id]) return
      if (next.runStatuses[id] === 'ok') emit({ type: 'COMMAND_OK', summary: '场景执行完成。' })
      if (next.runStatuses[id] === 'failed') emit({ type: 'COMMAND_REJECTED', reason: '场景执行失败，请查看执行详情。' })
    })
  }, [mascotVisible, emit])

  // 只读订阅场景运行步骤 note 或拦截 error（例如室外舒适温度说明、守卫拦截）
  const latestRunId = useLiveStore((s) => s.latestRunId)
  const runSteps = useLiveStore((s) => s.runSteps)
  useEffect(() => {
    if (!mascotVisible || !latestRunId) return
    const steps = runSteps[latestRunId]
    if (!steps) return
    const withMsg = Object.values(steps).filter(
      (st) => (st.note && st.note.trim() !== '') || (st.error && st.error.trim() !== ''),
    )
    const latest = withMsg[withMsg.length - 1]
    if (!latest) return
    const text = (latest.error && latest.error.trim()) || (latest.note && latest.note.trim()) || ''
    if (!text) return
    const key = `${latest.runId}:${latest.nodeId}:${text}`
    if (key === seenNoteRef.current) return
    seenNoteRef.current = key
    if (latest.error && latest.error.trim()) {
      emit({ type: 'COMMAND_REJECTED', reason: text })
    } else {
      emit({ type: 'WS_RUN_NOTE', note: text })
    }
  }, [latestRunId, runSteps, mascotVisible, emit])

  useEffect(() => {
    return () => {
      if (bubbleTimerRef.current) window.clearTimeout(bubbleTimerRef.current)
      if (idleTimerRef.current) window.clearTimeout(idleTimerRef.current)
    }
  }, [])

  const handleImportFolder = async (files: FileList) => {
    try {
      const list = Array.from(files)
      if (list.some(f => /\.model3\.json$/i.test(f.name))) {
        const { importCubism } = await import('./yoruno.ts')
        const model = await importCubism(list)
        setCubism(model)
        useThemeStore.getState().setMascotRenderer('live2d')
        toast.success('Live2D 已导入并缓存：' + model.name)
        return
      }
      const loaded = await importSakuraFolder(files)
      useThemeStore.getState().setMascotRenderer('sprite')
      setPack((prev) => {
        revokeSakuraPack(prev)
        return loaded
      })
      toast.success(`已导入本地角色包「${loaded.name}」（仅存于本机浏览器）`)
      emit({ type: 'BUTLER_REPLY', mood: '害羞', bubble: `立绘包「${loaded.name}」已就绪！` })
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '导入立绘包失败')
    }
  }

  const handleClearPack = async () => {
    if (live2d && cubism) {
      await clearCubism()
      setCubism(null)
      toast.success('已清除导入模型，恢复默认 Live2D')
      return
    }
    await clearSakuraPack()
    setPack((prev) => {
      revokeSakuraPack(prev)
      return null
    })
    toast.message('已还原为默认原创立绘')
  }

  if (!mascotVisible) return null

  return (
    <Popover open={panelOpen} onOpenChange={setPanelOpen}>
      {restricted ? (
        <PopoverTrigger asChild>
          <button type="button" className="inline-flex h-9 w-9 items-center justify-center rounded-md bg-accent-soft text-accent"
            aria-label={panelOpen ? '收起智能管家' : '打开智能管家'}><Sparkles className="h-4 w-4" /></button>
        </PopoverTrigger>
      ) : <div className="pointer-events-none fixed z-20 xl:z-40" style={layout.avatar}>
        {mascot.bubble && !panelOpen && (
          <div
            style={layout.bubble}
            className="absolute overflow-y-auto rounded-2xl rounded-br-sm border border-border-default bg-bg-surface/95 px-3 py-2 text-xs leading-relaxed text-text-primary shadow-lg"
          >
            {mascot.bubble}
          </div>
        )}
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={panelOpen ? '收起智能管家' : '打开智能管家'}
            className={`pointer-events-auto relative flex h-full w-full touch-none select-none items-end justify-center cursor-grab active:cursor-grabbing ${
              live2d ? '' : 'rounded-2xl border border-border-default/80 bg-bg-surface/85 p-1 shadow-xl backdrop-blur-md'
            }`}
            onPointerDown={e => {
              if (e.button !== 0 || !e.isPrimary) return
              e.currentTarget.setPointerCapture(e.pointerId)
              drag.current = { x: e.clientX - layout.avatar.left, y: e.clientY - layout.avatar.top, moved: false }
            }}
            onPointerMove={e => {
              const start = drag.current
              if (!start || !e.currentTarget.hasPointerCapture(e.pointerId)) return
              const x = e.clientX - start.x
              const y = e.clientY - start.y
              if (!start.moved && Math.hypot(x - layout.avatar.left, y - layout.avatar.top) < 5) return
              start.moved = true
              setPosition({ x, y })
            }}
            onPointerCancel={() => { drag.current = null }}
            onClick={e => {
              // 拖动结束时浏览器也可能派发 click，阻止它切换弹窗。
              if (e.detail && drag.current?.moved) e.preventDefault()
              drag.current = null
            }}
          >
            <MascotRenderer
              mood={mascot.mood}
              speaking={mascot.speaking}
              nodTick={mascot.nodTick}
              pack={pack}
              cubism={cubism ?? undefined}
              rendererKind={cubism === undefined && live2d ? 'sprite' : mascotRenderer}
            />
            <span className="absolute -left-1.5 -top-1.5 flex items-center gap-0.5 rounded-full bg-accent px-1.5 py-0.5 text-[10px] font-medium text-white shadow">
              <Sparkles className="h-2.5 w-2.5" />
              <span>管家</span>
              {due > 0 && <span role="status" className="rounded-full bg-bg-surface px-1 text-accent">Dot · {due}</span>}
            </span>
          </button>
        </PopoverTrigger>
      </div>}
      <ButlerPanel
        key={JSON.stringify([userId, storageScope, !!restricted])}
        layout={restricted ? { ...layout.panel, side: 'bottom', sideOffset: 6 } : layout.panel}
        live2d={live2d}
        modelName={cubism?.name}
        open={panelOpen}
        userId={userId}
        storageScope={storageScope}
        restricted={restricted}
        onInspect={onInspect}
        onClose={() => setPanelOpen(false)}
        onMascotEvent={emit}
        pack={pack}
        onImportFolder={handleImportFolder}
        onClearPack={handleClearPack}
      />
    </Popover>
  )
}
