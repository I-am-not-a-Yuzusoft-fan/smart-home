import { Component, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { lampLevel } from './lighting.ts'
import { mijiaSensorBase } from '../device/mijiaIdentity.ts'
import { useFrame } from '@react-three/fiber'
import { Html, useGLTF } from '@react-three/drei'
import * as THREE from 'three'
import type { Item, ItemType, Wall } from '../../api/client.ts'
import { resolveModelSpec, type ModelSpec } from '../assets/modelCatalog.ts'
import {
  CM_TO_M,
  WALL_HEIGHT_CUTAWAY_M,
  colorTempToHex,
  computeItemElevationM,
  isExteriorWallSmartHidden,
  planPointTo3D,
  planRotationTo3DYaw,
  type PlanBoundsM,
} from './geometry3d.ts'

type Props = {
  item: Item
  type?: ItemType
  hostWall?: Wall
  bounds: PlanBoundsM
  smartWallHide: boolean
  wallHeightM: number
  extraElevationM?: number
  isOn: boolean
  liveValues: Record<string, unknown>
  summary: string
  selected: boolean
  showAllLabels: boolean
  nightMode: boolean
  onSelect: () => void
}

/** GLB 加载失败时静默回退到程序化兜底网格，确保绝不白屏。 */
class GlbErrorBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children
  }
}

function NormalizedGlbMesh({
  url,
  widthM,
  depthM,
  heightM,
  yawDeg,
}: {
  url: string
  widthM: number
  depthM: number
  heightM: number
  yawDeg: number
}) {
  const { scene } = useGLTF(url)
  const cloned = useMemo(() => {
    const copy = scene.clone(true)
    const box = new THREE.Box3().setFromObject(copy)
    const size = new THREE.Vector3()
    const center = new THREE.Vector3()
    box.getSize(size)
    box.getCenter(center)

    const sx = size.x > 1e-4 ? widthM / size.x : 1
    const sy = size.y > 1e-4 ? heightM / size.y : 1
    const sz = size.z > 1e-4 ? depthM / size.z : 1
    copy.scale.set(sx, sy, sz)

    // 居中并贴地（y=0）
    const scaledBox = new THREE.Box3().setFromObject(copy)
    const scaledCenter = new THREE.Vector3()
    scaledBox.getCenter(scaledCenter)
    copy.position.set(-scaledCenter.x, -scaledBox.min.y, -scaledCenter.z)

    copy.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        obj.castShadow = true
        obj.receiveShadow = true
      }
    })
    return copy
  }, [scene, widthM, depthM, heightM])

  return (
    <group rotation={[0, (yawDeg * Math.PI) / 180, 0]}>
      <primitive object={cloned} />
    </group>
  )
}

function ProceduralItemMesh({
  typeKey,
  spec,
  widthM,
  depthM,
  wallHeightM,
  elevationM,
  isOn,
  liveValues,
  nightMode,
}: {
  typeKey: string
  spec: ModelSpec
  widthM: number
  depthM: number
  wallHeightM: number
  elevationM: number
  isOn: boolean
  liveValues: Record<string, unknown>
  nightMode: boolean
}) {
  const fanRef = useRef<THREE.Group>(null)
  const numVal = (k: string, fb: number) => {
    const v = liveValues[k]
    return typeof v === 'number' && Number.isFinite(v) ? v : fb
  }

  useFrame((_, delta) => {
    if (typeKey === 'fan' && isOn && fanRef.current) {
      const speed = liveValues.speed === 'high' ? 14 : liveValues.speed === 'mid' ? 9 : 5
      fanRef.current.rotation.z += delta * speed
    }
  })

  switch (typeKey) {
    case 'bed':
      return (
        <group>
          {/* 床架 */}
          <mesh position={[0, 0.16, 0]} castShadow receiveShadow>
            <boxGeometry args={[widthM, 0.24, depthM]} />
            <meshStandardMaterial color="#8c6d4f" roughness={0.75} />
          </mesh>
          {/* 床垫 */}
          <mesh position={[0, 0.34, 0.03]} castShadow receiveShadow>
            <boxGeometry args={[widthM - 0.08, 0.16, depthM - 0.12]} />
            <meshStandardMaterial color="#f8fafc" roughness={0.9} />
          </mesh>
          {/* 床头板 */}
          <mesh position={[0, 0.56, -depthM / 2 + 0.05]} castShadow>
            <boxGeometry args={[widthM, 0.85, 0.09]} />
            <meshStandardMaterial color="#7c5f44" roughness={0.7} />
          </mesh>
          {/* 双枕头 */}
          <mesh position={[-widthM * 0.22, 0.46, -depthM * 0.32]} castShadow>
            <boxGeometry args={[widthM * 0.36, 0.1, 0.34]} />
            <meshStandardMaterial color="#ffffff" roughness={0.85} />
          </mesh>
          <mesh position={[widthM * 0.22, 0.46, -depthM * 0.32]} castShadow>
            <boxGeometry args={[widthM * 0.36, 0.1, 0.34]} />
            <meshStandardMaterial color="#ffffff" roughness={0.85} />
          </mesh>
          {/* 被子 */}
          <mesh position={[0, 0.44, depthM * 0.14]} castShadow receiveShadow>
            <boxGeometry args={[widthM - 0.04, 0.08, depthM * 0.62]} />
            <meshStandardMaterial color="#93c5fd" roughness={0.88} />
          </mesh>
        </group>
      )

    case 'ceiling_light': {
      const brightness = numVal('brightness', isOn ? 75 : 0)
      const lightColor = colorTempToHex(numVal('color_temp', 4000))
      const intensity = isOn ? (brightness / 100) * (nightMode ? 5.5 : 2.2) : 0
      const r = Math.max(0.18, Math.min(widthM, depthM) / 2)
      return (
        <group>
          <mesh position={[0, -0.02, 0]}>
            <cylinderGeometry args={[r, r * 0.92, 0.05, 24]} />
            <meshStandardMaterial
              color={isOn ? lightColor : '#e2e8f0'}
              emissive={isOn ? lightColor : '#000000'}
              emissiveIntensity={isOn ? 1.4 : 0}
              roughness={0.3}
            />
          </mesh>
          {isOn ? <pointLight position={[0, -0.18, 0]} color={lightColor} intensity={intensity} distance={7.5} decay={2} /> : null}
        </group>
      )
    }

    case 'desk_lamp':
    case 'mijia_desk_lamp':
    case 'homekit_desk_lamp': {
      const level = isOn ? lampLevel(liveValues.brightness) : 0
      const lightColor = colorTempToHex(numVal('color_temp', 4500))
      const intensity = level * 5
      return (
        <group>
          <mesh position={[0, 0.02, 0]} castShadow>
            <cylinderGeometry args={[0.09, 0.11, 0.04, 16]} />
            <meshStandardMaterial color="#334155" roughness={0.5} />
          </mesh>
          <mesh position={[0, 0.22, -0.03]} rotation={[0.18, 0, 0]} castShadow>
            <cylinderGeometry args={[0.015, 0.015, 0.4, 12]} />
            <meshStandardMaterial color="#475569" metalness={0.4} roughness={0.4} />
          </mesh>
          <mesh position={[0, 0.39, 0.04]} rotation={[0.35, 0, 0]} castShadow>
            <coneGeometry args={[0.1, 0.11, 16]} />
            <meshStandardMaterial
              color={isOn ? lightColor : '#64748b'}
              emissive={isOn ? lightColor : '#000000'}
              emissiveIntensity={level * 2}
            />
          </mesh>
          {isOn ? <pointLight position={[0, 0.34, 0.08]} color={lightColor} intensity={intensity} distance={4.5} decay={2} /> : null}
        </group>
      )
    }

    case 'light_strip': {
      const brightness = numVal('brightness', isOn ? 55 : 0)
      const lightColor = colorTempToHex(numVal('color_temp', 3200))
      return (
        <group>
          <mesh position={[0, 0.02, 0]}>
            <boxGeometry args={[widthM, 0.035, Math.max(0.04, depthM * 0.5)]} />
            <meshStandardMaterial
              color={isOn ? lightColor : '#94a3b8'}
              emissive={isOn ? lightColor : '#000000'}
              emissiveIntensity={isOn ? 1.6 : 0}
            />
          </mesh>
          {isOn ? (
            <pointLight
              position={[0, -0.1, 0.15]}
              color={lightColor}
              intensity={(brightness / 100) * (nightMode ? 2.6 : 1.0)}
              distance={4}
              decay={2}
            />
          ) : null}
        </group>
      )
    }

    case 'ac': {
      const mode = typeof liveValues.mode === 'string' ? liveValues.mode : 'cool'
      const ledColor = !isOn ? '#64748b' : mode === 'heat' ? '#f97316' : mode === 'fan' ? '#10b981' : '#38bdf8'
      const bodyD = Math.max(0.22, depthM)
      return (
        <group>
          <mesh position={[0, 0.16, 0]} castShadow receiveShadow>
            <boxGeometry args={[Math.max(0.72, widthM), 0.28, bodyD]} />
            <meshStandardMaterial color="#f8fafc" roughness={0.35} />
          </mesh>
          {/* 出风口导风板 */}
          <mesh position={[0, 0.05, bodyD * 0.45]} rotation={[isOn ? 0.45 : 0, 0, 0]}>
            <boxGeometry args={[Math.max(0.62, widthM * 0.88), 0.04, 0.04]} />
            <meshStandardMaterial color="#cbd5e1" />
          </mesh>
          {/* 模式指示灯 */}
          <mesh position={[widthM * 0.35, 0.18, bodyD * 0.51]}>
            <boxGeometry args={[0.08, 0.025, 0.01]} />
            <meshStandardMaterial color={ledColor} emissive={isOn ? ledColor : '#000000'} emissiveIntensity={1.5} />
          </mesh>
        </group>
      )
    }

    case 'fan':
      return (
        <group>
          {/* 底座与立柱 */}
          <mesh position={[0, 0.03, 0]} castShadow receiveShadow>
            <cylinderGeometry args={[0.18, 0.2, 0.06, 20]} />
            <meshStandardMaterial color="#e2e8f0" roughness={0.5} />
          </mesh>
          <mesh position={[0, 0.46, 0]} castShadow>
            <cylinderGeometry args={[0.025, 0.03, 0.85, 12]} />
            <meshStandardMaterial color="#cbd5e1" metalness={0.3} roughness={0.4} />
          </mesh>
          {/* 风扇头与旋转扇叶 */}
          <group position={[0, 0.92, 0]}>
            <mesh rotation={[Math.PI / 2, 0, 0]} castShadow>
              <torusGeometry args={[0.21, 0.015, 10, 24]} />
              <meshStandardMaterial color="#94a3b8" metalness={0.4} roughness={0.4} />
            </mesh>
            <group ref={fanRef} position={[0, 0, 0.02]}>
              {[0, 1, 2].map((i) => (
                <mesh key={i} rotation={[0, 0, (i * Math.PI * 2) / 3]} position={[0, 0, 0]}>
                  <boxGeometry args={[0.06, 0.34, 0.015]} />
                  <meshStandardMaterial color={isOn ? '#38bdf8' : '#cbd5e1'} roughness={0.4} />
                </mesh>
              ))}
            </group>
          </group>
        </group>
      )

    case 'curtain':
    case 'smart_window': {
      const pos = Math.max(0, Math.min(100, numVal('position', 0)))
      const closedFrac = 1 - (pos / 100) * 0.72
      const panelW = (widthM / 2) * closedFrac
      const baseH = typeKey === 'curtain' ? 2.25 : 1.15
      const h = Math.max(0.32, Math.min(baseH, wallHeightM - elevationM - 0.04))
      const fill = typeKey === 'curtain' ? '#e5ddd3' : '#7dd3fc'
      return (
        <group>
          {/* 顶轨 */}
          <mesh position={[0, h, 0]}>
            <boxGeometry args={[widthM, 0.04, 0.05]} />
            <meshStandardMaterial color="#64748b" metalness={0.5} roughness={0.4} />
          </mesh>
          {/* 左片 */}
          <mesh position={[-widthM / 2 + panelW / 2, h / 2, 0]} castShadow>
            <boxGeometry args={[Math.max(0.08, panelW), h, 0.04]} />
            <meshStandardMaterial color={fill} transparent={typeKey === 'smart_window'} opacity={typeKey === 'smart_window' ? 0.55 : 0.95} roughness={0.85} />
          </mesh>
          {/* 右片 */}
          <mesh position={[widthM / 2 - panelW / 2, h / 2, 0]} castShadow>
            <boxGeometry args={[Math.max(0.08, panelW), h, 0.04]} />
            <meshStandardMaterial color={fill} transparent={typeKey === 'smart_window'} opacity={typeKey === 'smart_window' ? 0.55 : 0.95} roughness={0.85} />
          </mesh>
        </group>
      )
    }

    case 'smart_tv':
      return (
        <group>
          {/* 电视柜底座 */}
          <mesh position={[0, 0.22, 0]} castShadow receiveShadow>
            <boxGeometry args={[widthM, 0.42, Math.max(0.32, depthM)]} />
            <meshStandardMaterial color="#8c6d4f" roughness={0.7} />
          </mesh>
          {/* 电视屏幕 */}
          <mesh position={[0, 0.78, 0]} castShadow>
            <boxGeometry args={[widthM * 0.92, 0.62, 0.05]} />
            <meshStandardMaterial color="#0f172a" roughness={0.3} />
          </mesh>
          <mesh position={[0, 0.78, 0.03]}>
            <planeGeometry args={[widthM * 0.86, 0.56]} />
            <meshStandardMaterial
              color={isOn ? '#38bdf8' : '#1e293b'}
              emissive={isOn ? '#0ea5e9' : '#000000'}
              emissiveIntensity={isOn ? 0.9 : 0}
              roughness={0.2}
            />
          </mesh>
        </group>
      )

    case 'smart_lock': {
      const locked = liveValues.locked !== false
      const c = locked ? '#22c55e' : '#ef4444'
      return (
        <group>
          <mesh position={[0, 0.14, 0]} castShadow>
            <boxGeometry args={[0.1, 0.26, 0.08]} />
            <meshStandardMaterial color="#1e293b" metalness={0.5} roughness={0.35} />
          </mesh>
          <mesh position={[0, 0.2, 0.045]}>
            <sphereGeometry args={[0.02, 12, 12]} />
            <meshStandardMaterial color={c} emissive={c} emissiveIntensity={1.6} />
          </mesh>
        </group>
      )
    }

    case 'humidifier':
    case 'purifier': {
      const h = spec.heightM
      const r = Math.max(0.13, Math.min(widthM, depthM) / 2)
      return (
        <group>
          <mesh position={[0, h / 2, 0]} castShadow receiveShadow>
            <cylinderGeometry args={[r, r * 1.05, h, 24]} />
            <meshStandardMaterial color="#f8fafc" roughness={0.4} />
          </mesh>
          <mesh position={[0, h + 0.005, 0]} rotation={[-Math.PI / 2, 0, 0]}>
            <ringGeometry args={[r * 0.55, r * 0.72, 24]} />
            <meshStandardMaterial
              color={isOn ? '#10b981' : '#94a3b8'}
              emissive={isOn ? '#10b981' : '#000000'}
              emissiveIntensity={1.2}
            />
          </mesh>
        </group>
      )
    }

    case 'smart_plug':
    case 'sensor_th':
    case 'sensor_lux':
    case 'sensor_pir':
    case 'door_sensor': {
      const active = isOn || liveValues.occupied === true || liveValues.open === true
      const c = active ? '#22c55e' : spec.accentColor ?? '#38bdf8'
      return (
        <group>
          <mesh position={[0, 0.06, 0]} castShadow>
            <cylinderGeometry args={[0.07, 0.08, 0.12, 16]} />
            <meshStandardMaterial color="#f8fafc" roughness={0.4} />
          </mesh>
          <mesh position={[0, 0.13, 0]}>
            <sphereGeometry args={[0.022, 12, 12]} />
            <meshStandardMaterial color={c} emissive={c} emissiveIntensity={1.4} />
          </mesh>
        </group>
      )
    }

    default:
      // FR-2.4 通用兜底模型（任意运行时新建类型均自动适配尺寸与开关态）
      return (
        <group>
          <mesh position={[0, spec.heightM / 2, 0]} castShadow receiveShadow>
            <boxGeometry args={[widthM, spec.heightM, depthM]} />
            <meshStandardMaterial
              color={spec.color}
              emissive={isOn ? spec.accentColor ?? '#38bdf8' : '#000000'}
              emissiveIntensity={isOn ? 0.35 : 0}
              roughness={0.6}
            />
          </mesh>
        </group>
      )
  }
}

export function ItemModel3D({
  item,
  type,
  hostWall,
  bounds,
  smartWallHide,
  wallHeightM,
  extraElevationM = 0,
  isOn,
  liveValues,
  summary,
  selected,
  showAllLabels,
  nightMode,
  onSelect,
}: Props) {
  const [hovered, setHovered] = useState(false)
  const rootRef = useRef<THREE.Group>(null)
  const wallSyncScaleY = useRef(1)

  useEffect(() => {
    if (!hovered) return
    document.body.style.cursor = 'pointer'
    return () => {
      document.body.style.cursor = ''
    }
  }, [hovered])

  const sensor = mijiaSensorBase(item.typeKey)
  const spec = resolveModelSpec(sensor ? undefined : type, sensor ?? item.typeKey)
  const widthM = Math.max(0.12, (type?.defaultWidth ?? 60) * CM_TO_M)
  const depthM = Math.max(0.12, (type?.defaultDepth ?? 60) * CM_TO_M)
  const mount = type?.mount ?? 'floor'
  const pos = planPointTo3D(item.x, item.y)
  const elevationM = computeItemElevationM(item.typeKey, mount, wallHeightM) + extraElevationM
  const yaw = planRotationTo3DYaw(item.rotation)

  // 当挂在外墙上的窗帘/推窗器/灯带遇到「智能避让外墙」缩矮时，同步平滑缩放高度与标高，不突兀悬空
  useFrame(({ camera }, delta) => {
    if (!rootRef.current) return
    const shouldShrink =
      smartWallHide &&
      Boolean(hostWall) &&
      (mount === 'wall' || item.typeKey === 'curtain' || item.typeKey === 'smart_window' || item.typeKey === 'light_strip') &&
      isExteriorWallSmartHidden(hostWall!, bounds, camera.position.x, camera.position.z)
    const targetScale = shouldShrink ? WALL_HEIGHT_CUTAWAY_M / Math.max(0.5, wallHeightM) : 1
    const next = THREE.MathUtils.lerp(wallSyncScaleY.current, targetScale, Math.min(1, delta * 9))
    wallSyncScaleY.current = next
    rootRef.current.scale.y = next
    rootRef.current.position.y = elevationM * next
  })

  const lampColor = item.typeKey === 'lamp' ? colorTempToHex(typeof liveValues.color_temp === 'number' ? liveValues.color_temp : 2800) : undefined
  const lampBrightness = lampLevel(liveValues.brightness)

  const proceduralFallback = (
    <ProceduralItemMesh
      typeKey={sensor ?? item.typeKey}
      spec={spec}
      widthM={widthM}
      depthM={depthM}
      wallHeightM={wallHeightM}
      elevationM={elevationM}
      isOn={isOn}
      liveValues={liveValues}
      nightMode={nightMode}
    />
  )

  const showBadge = selected || hovered || showAllLabels
  const ringRadius = Math.max(widthM, depthM) * 0.62

  return (
    <group
      ref={rootRef}
      position={[pos.x, elevationM, pos.z]}
      rotation={[0, yaw, 0]}
      onClick={(e) => {
        e.stopPropagation()
        onSelect()
      }}
      onPointerOver={(e) => {
        e.stopPropagation()
        setHovered(true)
      }}
      onPointerOut={() => {
        setHovered(false)
      }}
    >
      {spec.strategy === 'glb' && spec.glbUrl ? (
        <GlbErrorBoundary fallback={proceduralFallback}>
          <Suspense fallback={proceduralFallback}>
            <NormalizedGlbMesh
              url={spec.glbUrl}
              widthM={widthM}
              depthM={depthM}
              heightM={spec.heightM}
              yawDeg={spec.yawDeg}
            />
          </Suspense>
        </GlbErrorBoundary>
      ) : (
        proceduralFallback
      )}

      {/* GLB 床头灯点光源联动 */}
      {item.typeKey === 'lamp' && isOn && lampColor ? (
        <pointLight
          position={[0, spec.heightM + 0.08, 0]}
          color={lampColor}
          intensity={lampBrightness * 5}
          distance={5}
          decay={2}
        />
      ) : null}

      {/* 选中 / 悬停光环 */}
      {selected || hovered ? (
        <mesh position={[0, 0.015, 0]} rotation={[-Math.PI / 2, 0, 0]}>
          <ringGeometry args={[ringRadius * 0.85, ringRadius, 32]} />
          <meshBasicMaterial color={selected ? '#4f6bed' : '#38bdf8'} transparent opacity={selected ? 0.9 : 0.55} side={THREE.DoubleSide} />
        </mesh>
      ) : null}

      {/* 中文 HTML 悬浮标签（避免 troika-three-text Node 兼容坑） */}
      {showBadge ? (
        <Html position={[0, spec.heightM + 0.22, 0]} center distanceFactor={9} zIndexRange={[10, 0]}>
          <div className="pointer-events-none whitespace-nowrap rounded-md border border-white/20 bg-slate-900/85 px-2 py-0.5 text-[11px] font-medium text-white shadow-md backdrop-blur-sm">
            <span>{item.name}</span>
            {summary ? <span className="ml-1.5 text-sky-300">{summary}</span> : null}
          </div>
        </Html>
      ) : null}
    </group>
  )
}
