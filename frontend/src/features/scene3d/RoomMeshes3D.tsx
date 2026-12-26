import { useEffect, useMemo, useRef, useState } from 'react'
import { useFrame } from '@react-three/fiber'
import { Html } from '@react-three/drei'
import * as THREE from 'three'
import type { Opening, Plan, Room, Wall } from '../../api/client.ts'
import { textureImage, getWallTextureSpec, resolveRoomTextureSpec, type TextureAssetKey } from '../assets/textures.ts'
import { polygonCentroid } from '../plan/dimensions.ts'
import {
  CM_TO_M,
  WALL_HEIGHT_CUTAWAY_M,
  WALL_HEIGHT_FULL_M,
  computeWallCutouts,
  isExteriorWallSmartHidden,
  sampleArcWallCenterlineM,
  type PlanBoundsM,
} from './geometry3d.ts'

export type WallViewMode = 'smart' | 'full' | 'cutaway'

type Props = {
  plan: Plan
  bounds: PlanBoundsM
  wallMode: WallViewMode
  showRoomLabels: boolean
  nightMode: boolean
  reflected: Map<string, THREE.Color>
  isDarkTheme: boolean
}

// 贴图异步到达后通过 key 重建材质，让 Three.js 重新编译带 USE_MAP 的着色器。
function useThreeTextures() {
  const [map, setMap] = useState<Partial<Record<TextureAssetKey, THREE.Texture>>>({})

  useEffect(() => {
    const created: THREE.Texture[] = []
    let active = true
    const specs = [resolveRoomTextureSpec('living'), resolveRoomTextureSpec('bedroom'),
      resolveRoomTextureSpec('bathroom'), resolveRoomTextureSpec('balcony'), getWallTextureSpec()]
    const pending = new Set(specs)
    function loadMissing() {
      for (const spec of pending) {
        pending.delete(spec)
        const { key, repeatPerMeter3D } = spec
        void textureImage(key).then(image => {
          if (!active) return
          const tex = new THREE.Texture(image)
          tex.wrapS = tex.wrapT = THREE.RepeatWrapping
          tex.colorSpace = THREE.SRGBColorSpace
          tex.repeat.set(repeatPerMeter3D, repeatPerMeter3D)
          tex.needsUpdate = true
          created.push(tex)
          setMap(prev => ({ ...prev, [key]: tex }))
        }).catch(() => { if (active) pending.add(spec) })
      }
    }
    loadMissing()
    window.addEventListener('online', loadMissing)
    return () => {
      active = false
      window.removeEventListener('online', loadMissing)
      for (const tex of created) tex.dispose()
    }
  }, [])

  return map
}

function RoomFloor3D({
  room,
  reflected,
  texture,
  fallbackColor,
}: {
  reflected?: THREE.Color
  room: Room
  texture?: THREE.Texture
  fallbackColor: string
}) {
  const geometry = useMemo(() => {
    if (room.ring.length < 3) return null
    const shape = new THREE.Shape()
    room.ring.forEach((pt, idx) => {
      const x = pt.x * CM_TO_M
      const y = -pt.y * CM_TO_M
      if (idx === 0) shape.moveTo(x, y)
      else shape.lineTo(x, y)
    })
    shape.closePath()
    const geo = new THREE.ShapeGeometry(shape)
    geo.rotateX(-Math.PI / 2)
    return geo
  }, [room.ring])

  useEffect(() => {
    return () => {
      geometry?.dispose()
    }
  }, [geometry])

  if (!geometry) return null
  return (
    <mesh geometry={geometry} position={[0, 0.002, 0]} receiveShadow>
      <meshStandardMaterial
        key={texture?.uuid ?? 'solid'}
        map={texture ?? null}
        emissive={reflected ?? 0}
        emissiveMap={texture ?? null}
        color={texture ? '#ffffff' : fallbackColor}
        roughness={0.82}
        metalness={0.04}
      />
    </mesh>
  )
}

function StraightWall3D({
  wall,
  openings,
  wallHeightM,
  wallTexture,
  wallTint,
  capColor,
  smartHide,
  bounds,
}: {
  wall: Wall
  openings: Opening[]
  wallHeightM: number
  wallTexture?: THREE.Texture
  wallTint: string
  capColor: string
  smartHide: boolean
  bounds: PlanBoundsM
}) {
  const dx = (wall.bx - wall.ax) * CM_TO_M
  const dz = (wall.by - wall.ay) * CM_TO_M
  const lengthM = Math.hypot(dx, dz)
  const thickM = Math.max(0.06, wall.thickness * CM_TO_M)
  const yaw = -Math.atan2(dz, dx)

  const groupRef = useRef<THREE.Group>(null)
  const currentScaleY = useRef(1)

  useFrame(({ camera }, delta) => {
    if (!groupRef.current) return
    const hidden = smartHide && isExteriorWallSmartHidden(wall, bounds, camera.position.x, camera.position.z)
    const targetScale = hidden ? WALL_HEIGHT_CUTAWAY_M / Math.max(0.5, wallHeightM) : 1
    const next = THREE.MathUtils.lerp(currentScaleY.current, targetScale, Math.min(1, delta * 9))
    currentScaleY.current = next
    groupRef.current.scale.y = next
  })

  const cutouts = useMemo(
    () => computeWallCutouts(wall, openings, wallHeightM),
    [wall, openings, wallHeightM],
  )

  const geometry = useMemo(() => {
    if (lengthM < 0.05) return null
    const shape = new THREE.Shape()
    shape.moveTo(0, 0)
    shape.lineTo(lengthM, 0)
    shape.lineTo(lengthM, wallHeightM)
    shape.lineTo(0, wallHeightM)
    shape.closePath()

    for (const c of cutouts) {
      const hole = new THREE.Path()
      hole.moveTo(c.startM, c.sillM)
      hole.lineTo(c.endM, c.sillM)
      hole.lineTo(c.endM, c.topM)
      hole.lineTo(c.startM, c.topM)
      hole.closePath()
      shape.holes.push(hole)
    }

    const geo = new THREE.ExtrudeGeometry(shape, {
      depth: thickM,
      bevelEnabled: false,
    })
    geo.translate(0, 0, -thickM / 2)
    return geo
  }, [lengthM, wallHeightM, thickM, cutouts])

  useEffect(() => {
    return () => {
      geometry?.dispose()
    }
  }, [geometry])

  if (!geometry) return null

  return (
    <group ref={groupRef} position={[wall.ax * CM_TO_M, 0, wall.ay * CM_TO_M]} rotation={[0, yaw, 0]}>
      <mesh geometry={geometry} castShadow receiveShadow>
        <meshStandardMaterial
          key={wallTexture?.uuid ?? 'solid'}
          map={wallTexture ?? null}
          color={wallTint}
          roughness={0.88}
          metalness={0.02}
        />
      </mesh>
      {/* 建筑剖面墙顶封顶线（Wall Top Cap），增强鸟瞰户型轮廓可读性 */}
      <mesh position={[lengthM / 2, wallHeightM + 0.012, 0]}>
        <boxGeometry args={[lengthM + thickM * 0.6, 0.024, thickM + 0.014]} />
        <meshStandardMaterial color={capColor} roughness={0.65} />
      </mesh>

      {/* 门窗洞口装饰框、半透明玻璃与木门扇 */}
      {cutouts.map((c) => {
        const w = c.endM - c.startM
        const h = c.topM - c.sillM
        const cx = (c.startM + c.endM) / 2
        const cy = (c.sillM + c.topM) / 2
        if (c.kind === 'window') {
          return (
            <group key={c.id} position={[cx, cy, 0]}>
              {/* 窗玻璃 */}
              <mesh>
                <boxGeometry args={[w, h, 0.02]} />
                <meshPhysicalMaterial
                  color="#bae6fd"
                  transparent
                  opacity={0.34}
                  roughness={0.12}
                  metalness={0.1}
                />
              </mesh>
              {/* 窗台板 */}
              <mesh position={[0, -h / 2 + 0.02, 0]} castShadow receiveShadow>
                <boxGeometry args={[w + 0.04, 0.04, thickM + 0.04]} />
                <meshStandardMaterial color="#e2e8f0" roughness={0.6} />
              </mesh>
              {/* 窗框竖棂 */}
              <mesh>
                <boxGeometry args={[0.03, h, 0.04]} />
                <meshStandardMaterial color="#64748b" roughness={0.5} />
              </mesh>
            </group>
          )
        }
        return (
          <group key={c.id} position={[c.startM, c.sillM, 0]}>
            {/* 门框左右立柱 */}
            <mesh position={[0.02, h / 2, 0]} castShadow>
              <boxGeometry args={[0.04, h, thickM + 0.02]} />
              <meshStandardMaterial color="#8c6d4f" roughness={0.7} />
            </mesh>
            <mesh position={[w - 0.02, h / 2, 0]} castShadow>
              <boxGeometry args={[0.04, h, thickM + 0.02]} />
              <meshStandardMaterial color="#8c6d4f" roughness={0.7} />
            </mesh>
            {/* 微微敞开的木门扇（便于 3D 通透观察） */}
            <group position={[0.04, 0, 0]} rotation={[0, -Math.PI / 5, 0]}>
              <mesh position={[(w - 0.08) / 2, h / 2, 0]} castShadow>
                <boxGeometry args={[Math.max(0.2, w - 0.08), Math.max(0.2, h - 0.02), 0.035]} />
                <meshStandardMaterial color="#b08968" roughness={0.65} />
              </mesh>
            </group>
          </group>
        )
      })}
    </group>
  )
}

function ArcWall3D({
  wall,
  wallHeightM,
  wallTexture,
  wallTint,
}: {
  wall: Wall
  wallHeightM: number
  wallTexture?: THREE.Texture
  wallTint: string
}) {
  const geometry = useMemo(() => {
    const pts = sampleArcWallCenterlineM(wall)
    if (pts.length < 2) return null
    const half = Math.max(0.03, (wall.thickness * CM_TO_M) / 2)
    const left: Array<[number, number]> = []
    const right: Array<[number, number]> = []

    for (let i = 0; i < pts.length; i++) {
      const prev = pts[Math.max(0, i - 1)]
      const next = pts[Math.min(pts.length - 1, i + 1)]
      const tx = next.x - prev.x
      const tz = next.z - prev.z
      const len = Math.hypot(tx, tz) || 1
      const nx = -tz / len
      const nz = tx / len
      left.push([pts[i].x + nx * half, -(pts[i].z + nz * half)])
      right.push([pts[i].x - nx * half, -(pts[i].z - nz * half)])
    }

    const shape = new THREE.Shape()
    left.forEach(([x, y], idx) => {
      if (idx === 0) shape.moveTo(x, y)
      else shape.lineTo(x, y)
    })
    for (let i = right.length - 1; i >= 0; i--) {
      shape.lineTo(right[i][0], right[i][1])
    }
    shape.closePath()
    const geo = new THREE.ExtrudeGeometry(shape, { depth: wallHeightM, bevelEnabled: false })
    geo.rotateX(-Math.PI / 2)
    return geo
  }, [wall, wallHeightM])

  useEffect(() => {
    return () => {
      geometry?.dispose()
    }
  }, [geometry])

  if (!geometry) return null
  return (
    <mesh geometry={geometry} castShadow receiveShadow>
      <meshStandardMaterial
        key={wallTexture?.uuid ?? 'solid'}
        map={wallTexture ?? null}
        color={wallTint}
        roughness={0.88}
        metalness={0.02}
      />
    </mesh>
  )
}

export function RoomMeshes3D({ plan, bounds, wallMode, showRoomLabels, nightMode, isDarkTheme, reflected }: Props) {
  const textures = useThreeTextures()
  const wallSpec = getWallTextureSpec()
  const wallTint = nightMode || isDarkTheme ? '#cbd5e1' : wallSpec.fallbackColor
  const capColor = nightMode || isDarkTheme ? '#334155' : '#475569'
  const wallHeightM = wallMode === 'cutaway' ? WALL_HEIGHT_CUTAWAY_M : WALL_HEIGHT_FULL_M

  return (
    <group>
      {/* 房间地板（按 room.kind 自动贴 CC0 无缝贴图）；房间名仅在开启「常显标签」时显示，保持 3D 画面干净 */}
      {plan.rooms.map((room) => {
        const spec = resolveRoomTextureSpec(room.kind)
        const centroid = showRoomLabels && room.name ? polygonCentroid(room.ring) : null
        return (
          <group key={room.hash}>
            <RoomFloor3D
              room={room}
              reflected={reflected.get(room.hash)}
              texture={textures[spec.key]}
              fallbackColor={spec.fallbackColor}
            />
            {showRoomLabels && room.name && centroid ? (
              <Html
                position={[centroid.x * CM_TO_M, 0.08, centroid.y * CM_TO_M]}
                center
                distanceFactor={14}
                zIndexRange={[1, 0]}
              >
                <div className="pointer-events-none select-none whitespace-nowrap rounded-md border border-white/15 bg-slate-900/65 px-2 py-0.5 text-[10px] font-medium tracking-wide text-white/95 backdrop-blur-sm">
                  {room.name} · {room.areaM2.toFixed(1)}㎡
                </div>
              </Html>
            ) : null}
          </group>
        )
      })}

      {/* 墙体（直墙挖门窗洞 + 建筑封顶边 + 智能外墙避让 + 弧墙挤出） */}
      {plan.walls.map((wall) =>
        Math.abs(wall.arcExtent) >= 0.5 ? (
          <ArcWall3D
            key={wall.id}
            wall={wall}
            wallHeightM={wallHeightM}
            wallTexture={textures.wall_plaster}
            wallTint={wallTint}
          />
        ) : (
          <StraightWall3D
            key={wall.id}
            wall={wall}
            openings={plan.openings}
            wallHeightM={wallHeightM}
            wallTexture={textures.wall_plaster}
            wallTint={wallTint}
            capColor={capColor}
            smartHide={wallMode === 'smart'}
            bounds={bounds}
          />
        ),
      )}
    </group>
  )
}
