import { Component, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Color } from 'three'
import { daylightAt, roomLight, type LightMode } from './lighting.ts'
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
import type { TextureImages } from '../assets/textures.ts'
import { RoomMeshes3D, type WallViewMode } from './RoomMeshes3D.tsx'

export type CameraPreset = 'isometric' | 'top' | 'indoor'

type Props = {
  images: TextureImages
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
  images,
  plan,
  items,
  types,
  selectedItemId,
  nowMs,
  onSelectItem,
  onFallbackTo2D,
}: Props) {
  const [wallMode, setWallMode] = useState<WallViewMode>('smart')
  const [lightMode, setLightMode] = useState<LightMode>('auto')
  const daylight = daylightAt(new Date(nowMs), lightMode)
  const nightMode = daylight < 0.5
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
  const dayBackground = isDarkTheme ? '#334155' : theme === 'sakura-glass' ? '#fdf2f8' : '#eef2f6'
  const blend = (night: string, day: string) => new Color(night).lerp(new Color(day), daylight)
  const bgColor = blend('#0b1120', dayBackground)
  const ambientIntensity = 0.1 + daylight * 0.62
  const sunIntensity = 0.08 + daylight * 1.07
  const sunColor = blend('#93c5fd', theme === 'sakura-glass' ? '#ffe4e6' : '#fffbeb')
  const devices = items.map((item) => {
    const typ = typeByKey.get(item.typeKey)
    const ready = item.kind !== 'device' || deviceReady(item, typ)
    const vals = item.kind === 'device' && ready ? liveValuesFor(liveStates, item.id, typ, nowMs) : {}
    return { item, typ, ready, vals, isOn: vals.power === true || vals.on === true }
  })
  const reflected = roomLight(plan.rooms, devices, daylight)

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

          <div className="inline-flex items-center rounded-md bg-bg-subtle p-0.5 text-[11px]">
            <button
              type="button"
              aria-pressed={lightMode === 'auto'}
              onClick={() => setLightMode('auto')}
              className="rounded px-2 py-0.5 aria-pressed:bg-accent aria-pressed:text-white"
              title="跟随本地时间，晨昏自动调光"
            >
              自动光照
            </button>
            <button
              type="button"
              onClick={() => setLightMode(nightMode ? 'day' : 'night')}
              className="inline-flex items-center gap-1 rounded px-2 py-0.5 aria-pressed:bg-indigo-600 aria-pressed:text-white"
              aria-pressed={lightMode !== 'auto'}
              title="仅切换 3D 预览，点击自动光照恢复跟随时间"
            >
              {nightMode ? <Sun size={12} /> : <Moon size={12} />}
              {nightMode ? '测试白天' : '测试夜晚'}
            </button>
          </div>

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
              blend('#1e293b', '#ffffff'),
              blend('#0f172a', '#d6d3d1'),
              0.2 + daylight * 0.25,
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
            opacity={0.25 + daylight * 0.1}
            scale={Math.max(16, bounds.span * 1.8)}
            blur={2.2}
            far={4}
          />

          <RoomMeshes3D
            images={images}
            plan={plan}
            bounds={bounds}
            wallMode={wallMode}
            showRoomLabels={showAllLabels}
            nightMode={nightMode}
            isDarkTheme={isDarkTheme}
            reflected={reflected}
          />

          {devices.map(({ item, typ, ready, vals, isOn }) => {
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
                nightMode={nightMode}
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
