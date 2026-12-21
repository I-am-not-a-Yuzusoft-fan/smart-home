import { useCallback, useEffect, useReducer, useRef, useState } from 'react'
import { Sparkles } from 'lucide-react'
import { toast } from 'sonner'
import { useThemeStore } from '../../lib/themeStore.ts'
import { useLiveStore } from '../../store/liveState.ts'
import ButlerPanel from './ButlerPanel.tsx'
import { createInitialMascotState, reduceMascot, type MascotEvent } from './director.ts'
import { MascotRenderer } from './MascotRenderers.tsx'
import { clearSakuraPack, importSakuraFolder, loadSakuraPack, revokeSakuraPack, type LoadedSakuraPack } from './sakuraImport.ts'

/**
 * 看板娘悬浮层：
 * 1. 受 themeStore.mascotVisible 开关控制，关闭后完全卸载零占位。
 * 2. 只读订阅 useLiveStore 的连接状态与场景运行 note，驱动情绪与气泡（绝不反向写状态）。
 * 3. 外层容器 pointer-events-none，绝不阻挡户型画布拖拽与点选。
 */
export default function MascotLayer({ userId }: { userId?: string }) {
  const mascotVisible = useThemeStore((s) => s.mascotVisible)
  const mascotRenderer = useThemeStore((s) => s.mascotRenderer)
  const live2dModelUrl = useThemeStore((s) => s.live2dModelUrl)

  const [panelOpen, setPanelOpen] = useState(false)
  const [pack, setPack] = useState<LoadedSakuraPack | null>(null)
  const [mascot, dispatch] = useReducer(reduceMascot, undefined, createInitialMascotState)

  const bubbleTimerRef = useRef<number | null>(null)
  const idleTimerRef = useRef<number | null>(null)
  const prevConnectedRef = useRef<boolean | null>(null)
  const seenNoteRef = useRef<string>('')

  const emit = useCallback((ev: MascotEvent) => {
    dispatch(ev)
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
      const loaded = await importSakuraFolder(files)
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
    await clearSakuraPack()
    setPack((prev) => {
      revokeSakuraPack(prev)
      return null
    })
    toast.message('已还原为默认原创立绘')
  }

  if (!mascotVisible) return null

  return (
    <div className="pointer-events-none fixed bottom-4 right-4 z-40 flex flex-col items-end gap-2.5">
      <ButlerPanel
        open={panelOpen}
        userId={userId}
        onClose={() => setPanelOpen(false)}
        onMascotEvent={emit}
        pack={pack}
        onImportFolder={handleImportFolder}
        onClearPack={handleClearPack}
      />

      <div className="pointer-events-auto relative flex items-end gap-2">
        {/* 实时气泡 */}
        {mascot.bubble && !panelOpen ? (
          <div
            className="mb-2 max-w-[240px] rounded-2xl rounded-br-sm border border-border-default bg-bg-surface/95 px-3 py-2 text-xs leading-relaxed text-text-primary shadow-lg"
            style={{ backdropFilter: 'blur(var(--glass-blur, 12px))' }}
          >
            {mascot.bubble}
          </div>
        ) : null}

        {/* 看板娘立绘按钮 */}
        <button
          type="button"
          onClick={() => setPanelOpen((v) => !v)}
          aria-label={panelOpen ? '收起智能管家' : '打开智能管家'}
          className="group relative flex h-24 w-24 items-end justify-center rounded-2xl border border-border-default/80 bg-bg-surface/85 p-1 shadow-xl transition-transform hover:scale-[1.03] active:scale-[0.98]"
          style={{ backdropFilter: 'blur(var(--glass-blur, 12px))' }}
        >
          <MascotRenderer
            mood={mascot.mood}
            speaking={mascot.speaking}
            nodTick={mascot.nodTick}
            pack={pack}
            rendererKind={mascotRenderer}
            live2dModelUrl={live2dModelUrl}
          />
          <span className="absolute -left-1.5 -top-1.5 flex items-center gap-0.5 rounded-full bg-accent px-1.5 py-0.5 text-[10px] font-medium text-white shadow">
            <Sparkles className="h-2.5 w-2.5" />
            <span>管家</span>
          </span>
        </button>
      </div>
    </div>
  )
}
