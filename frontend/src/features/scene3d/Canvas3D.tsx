import { Component, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Canvas, useThree } from '@react-three/fiber'
import { ContactShadows, OrbitControls } from '@react-three/drei'
import { Box, Eye, Layers, Moon, Sun, Tag } from 'lucide-react'
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib'
import type { Item, ItemType, Plan } from '../../api/client.ts'
import { liveValuesFor, stateSummary } from '../control/live.ts'
import { deviceReady } from '../device/binding.ts'
import { resolveTabletopElevationM } from '../plan/collision.ts'
import { useThemeStore } from '../../lib/themeStore.ts'
import { useLiveStore } from '../../store/liveState.ts'
import {
  WALL_HEIGHT_CUTAWAY_M,
  WALL_HEIGHT_FULL_M,
  computePlanBoundsM,
  type PlanBoundsM,
} from './geometry3d.ts'
import { ItemModel3D } from './ItemModel3D.tsx'
import { RoomMeshes3D, type WallViewMode } from './RoomMeshes3D.tsx'

export type CameraPreset = 'isometric' | 'top' | 'indoor'

type Props = {
  plan: Plan
  items: Item[]
  types: ItemType[]
  selectedItemId: string | null
  nowMs: number
  onSelectItem: (id: string | null) => void
  onFallbackTo2D: () => void
}

function hasWebGL2(): boolean {
  if (typeof document === 'undefined') return false
  try {
    const canvas = document.createElement('canvas')
    const gl = canvas.getContext('webgl2')
    if (!gl) return false
    gl.getExtension('WEBGL_lose_context')?.loseContext()
    return true
  } catch {
    return false
  }
}

class SceneErrorBoundary extends Component<
  { onFallback: () => void; children: ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false }
  static getDerivedStateFromError() {
    return { hasError: true }
  }
  render() {
    if (this.state.hasError) {
      return (
        <div className="flex h-full w-full flex-col items-center justify-center gap-3 p-6 text-center">
          <Box className="h-8 w-8 text-text-muted" />
          <p className="text-sm font-medium text-text-primary">三维渲染上下文异常，已自动保护</p>
          <button
            type="button"
            onClick={this.props.onFallback}
            className="rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-white"
          >
            返回 2D 平面图
          </button>
        </div>
      )
    }
    return this.props.children
  }
}

function CameraRig({
  bounds,
  preset,
  presetTick,
}: {
  bounds: PlanBoundsM
  preset: CameraPreset
  presetTick: number
}) {
  const { camera } = useThree()
  const controlsRef = useRef<OrbitControlsImpl>(null)

  useEffect(() => {
    const { centerX, centerZ, span } = bounds
    const dist = Math.max(5.5, span * 0.95)
    if (preset === 'top') {
      camera.position.set(centerX, dist * 1.15, centerZ + 0.01)
    } else if (preset === 'indoor') {
      camera.position.set(centerX - span * 0.22, 1.75, centerZ + span * 0.25)
    } else {
      // isometric
      camera.position.set(centerX - dist * 0.55, dist * 0.68, centerZ + dist * 0.65)
    }
    camera.lookAt(centerX, 0.5, centerZ)
    if (controlsRef.current) {
      controlsRef.current.target.set(centerX, 0.4, centerZ)
      controlsRef.current.update()
    }
  }, [bounds, preset, presetTick, camera])

  return (
    <OrbitControls
      ref={controlsRef}
      makeDefault
      enableDamping
      dampingFactor={0.08}
      maxPolarAngle={Math.PI / 2 - 0.05}
      minDistance={1.5}
      maxDistance={28}
    />
  )
}

export default function Canvas3D({
  plan,
  items,
  types,
  selectedItemId,
  nowMs,
  onSelectItem,
  onFallbackTo2D,
}: Props) {
  const [wallMode, setWallMode] = useState<WallViewMode>('smart')
  const [nightMode, setNightMode] = useState(false)
  const [showAllLabels, setShowAllLabels] = useState(false)
  const [preset, setPreset] = useState<CameraPreset>('isometric')
  const [presetTick, setPresetTick] = useState(0)

  const theme = useThemeStore((s) => s.theme)
  const liveStates = useLiveStore((s) => s.states)
  const typeByKey = useMemo(() => new Map(types.map((t) => [t.key, t])), [types])
  const wallById = useMemo(() => new Map(plan.walls.map((w) => [w.id, w])), [plan.walls])
  const bounds = useMemo(() => computePlanBoundsM(plan), [plan])

  const webglOk = useMemo(() => hasWebGL2(), [])
  if (!webglOk) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-3 p-6 text-center">
        <Box className="h-8 w-8 text-text-muted" />
        <p className="text-sm font-medium text-text-primary">当前浏览器不支持 WebGL2，无法启用 3D 视图</p>
        <button
          type="button"
          onClick={onFallbackTo2D}
          className="rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-white"
        >
          返回 2D 平面图
        </button>
      </div>
    )
  }

  const wallHeightM = wallMode === 'cutaway' ? WALL_HEIGHT_CUTAWAY_M : WALL_HEIGHT_FULL_M
  const isDarkTheme = theme === 'ark-hud'
  const effectiveNight = nightMode || isDarkTheme

  // 三套皮肤联动背景与光照氛围
  const bgColor = nightMode
    ? '#0b1120'
    : theme === 'ark-hud'
      ? '#0f172a'
      : theme === 'sakura-glass'
        ? '#fdf2f8'
        : '#eef2f6'

  const ambientIntensity = nightMode ? 0.18 : theme === 'ark-hud' ? 0.32 : 0.72
  const sunIntensity = nightMode ? 0.25 : theme === 'ark-hud' ? 0.5 : 1.15
  const sunColor = nightMode ? '#93c5fd' : theme === 'sakura-glass' ? '#ffe4e6' : '#fffbeb'

  return (
    <SceneErrorBoundary onFallback={onFallbackTo2D}>
      <div className="relative h-full w-full select-none">
        {/* 3D 顶部控制浮条（视角预设 / 矮墙剖面 / 日夜景灯光 / 常显标签） */}
        <div
          className="pointer-events-auto absolute left-3 top-3 z-20 flex flex-wrap items-center gap-1.5 rounded-xl border border-border-default bg-bg-surface/90 px-2.5 py-1.5 text-xs shadow-lg"
          style={{ backdropFilter: 'blur(var(--glass-blur, 12px))' }}
        >
          <span className="mr-1 inline-flex items-center gap-1 font-medium text-text-primary">
            <Eye className="h-3.5 w-3.5 text-accent" />
            视角
          </span>
          {(
            [
              ['isometric', '等轴鸟瞰'],
              ['top', '顶视'],
              ['indoor', '室内平视'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => {
                setPreset(id)
                setPresetTick((t) => t + 1)
              }}
              className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors ${
                preset === id ? 'bg-accent text-white' : 'text-text-secondary hover:bg-bg-subtle'
              }`}
            >
              {label}
            </button>
          ))}

          <span className="mx-0.5 h-3.5 w-px bg-border-default" />

          <div className="inline-flex items-center rounded-md bg-bg-subtle p-0.5">
            {(
              [
                ['smart', '智能避让'],
                ['full', '完整墙高'],
                ['cutaway', '矮墙剖面'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setWallMode(id)}
                className={`inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-medium transition-colors ${
                  wallMode === id ? 'bg-accent text-white' : 'text-text-secondary hover:text-text-primary'
                }`}
                title="智能避让：旋转视角时自动降低挡在镜头前的近处外墙"
              >
                {id === 'smart' ? <Layers className="h-3 w-3" /> : null}
                <span>{label}</span>
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => setNightMode((v) => !v)}
            className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors ${
              nightMode ? 'bg-indigo-600 text-white' : 'text-text-secondary hover:bg-bg-subtle'
            }`}
            title="切换日间/夜景环境光（夜景模式下开灯效果更直观）"
          >
            {nightMode ? <Moon className="h-3 w-3" /> : <Sun className="h-3 w-3" />}
            <span>{nightMode ? '夜景灯光' : '日间光照'}</span>
          </button>

          <button
            type="button"
            onClick={() => setShowAllLabels((v) => !v)}
            className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors ${
              showAllLabels ? 'bg-accent text-white' : 'text-text-secondary hover:bg-bg-subtle'
            }`}
          >
            <Tag className="h-3 w-3" />
            <span>{showAllLabels ? '隐藏标签' : '常显标签'}</span>
          </button>
        </div>

        <Canvas
          shadows
          dpr={[1, 2]}
          camera={{ fov: 45, near: 0.1, far: 80 }}
          onPointerMissed={() => onSelectItem(null)}
        >
          <color attach="background" args={[bgColor]} />
          <ambientLight intensity={ambientIntensity} />
          <hemisphereLight
            args={[
              effectiveNight ? '#1e293b' : '#ffffff',
              effectiveNight ? '#0f172a' : '#d6d3d1',
              effectiveNight ? 0.25 : 0.45,
            ]}
          />
          <directionalLight
            position={[bounds.centerX - 4, 11, bounds.centerZ + 5]}
            intensity={sunIntensity}
            color={sunColor}
            castShadow
            shadow-mapSize={[1024, 1024]}
            shadow-camera-left={-12}
            shadow-camera-right={12}
            shadow-camera-top={12}
            shadow-camera-bottom={-12}
          />

          {/* 地面柔影与底座 */}
          <ContactShadows
            position={[bounds.centerX, 0.001, bounds.centerZ]}
            opacity={effectiveNight ? 0.25 : 0.35}
            scale={Math.max(16, bounds.span * 1.8)}
            blur={2.2}
            far={4}
          />

          <RoomMeshes3D
            plan={plan}
            bounds={bounds}
            wallMode={wallMode}
            showRoomLabels={showAllLabels}
            nightMode={nightMode}
            isDarkTheme={isDarkTheme}
          />

          {items.map((item) => {
            const typ = typeByKey.get(item.typeKey)
            const ready = item.kind !== 'device' || deviceReady(item, typ)
            const vals = item.kind === 'device' && ready ? liveValuesFor(liveStates, item.id, typ, nowMs) : {}
            const isOn = ready && (vals.power === true || vals.on === true)
            const summary = item.kind === 'device' ? (ready ? stateSummary(typ, vals) : '未接入') : ''
            const tabletopElevM = resolveTabletopElevationM(item, items, typeByKey)
            return (
              <ItemModel3D
                key={item.id}
                item={item}
                type={typ}
                hostWall={item.wallId ? wallById.get(item.wallId) : undefined}
                bounds={bounds}
                smartWallHide={wallMode === 'smart'}
                wallHeightM={wallHeightM}
                extraElevationM={tabletopElevM}
                isOn={isOn}
                liveValues={vals}
                summary={summary}
                selected={item.id === selectedItemId}
                showAllLabels={showAllLabels}
                nightMode={effectiveNight}
                onSelect={() => onSelectItem(item.id)}
              />
            )
          })}

          <CameraRig bounds={bounds} preset={preset} presetTick={presetTick} />
        </Canvas>
      </div>
    </SceneErrorBoundary>
  )
}
