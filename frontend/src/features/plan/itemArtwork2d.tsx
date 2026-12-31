import { memo } from 'react'
import { Circle as KonvaCircle, Line as KonvaLine, Rect as KonvaRect } from 'react-konva'
import type { ItemType } from '../../api/client.ts'
import type { CanvasTheme } from '../../lib/useCanvasTheme.ts'
import { colorTempToHex } from '../scene3d/geometry3d.ts'
import { mijiaSensorBase } from '../device/mijiaIdentity.ts'

// 素材缩略图、拖动图案和画布共用同一份几何，SVG 整体设置透明度，避免内部图形叠加变深。
const canvasShapes = { Circle: KonvaCircle, Line: KonvaLine, Rect: KonvaRect }
type Paint = {
  fill?: string
  stroke?: string
  strokeWidth?: number
  opacity?: number
  dash?: number[]
  listening?: boolean
}
const svgShapes = {
  Rect({ cornerRadius, dash, listening: _listening, ...props }: Paint & {
    x?: number; y?: number; width: number; height: number; cornerRadius?: number
  }) {
    return <rect {...props} rx={cornerRadius} strokeDasharray={dash?.join(' ')} />
  },
  Circle({ x, y, radius, listening: _listening, ...props }: Paint & { x: number; y: number; radius: number }) {
    return <circle {...props} cx={x} cy={y} r={radius} />
  },
  Line({ points, lineCap, dash, ...props }: Paint & { points: number[]; lineCap?: 'round' }) {
    return <polyline {...props} points={points.join(' ')} strokeLinecap={lineCap} strokeDasharray={dash?.join(' ')} />
  },
}

export const ItemGraphic = memo(function ItemGraphic({ type, theme }: { type: ItemType; theme: CanvasTheme }) {
  const { defaultWidth: width, defaultDepth: depth } = type
  return (
    <svg viewBox={`0 0 ${width} ${depth}`} width="100%" height="100%" fill="none" overflow="visible" aria-hidden="true">
      <ItemArtwork2D svg typeKey={type.key} kind={type.kind} width={width} depth={depth}
        isOn={false} liveValues={{}} selected={false} hovered={false} theme={theme} />
    </svg>
  )
})

type ArtworkProps = {
  svg?: boolean
  viewportScale?: number
  typeKey: string
  kind: 'furniture' | 'device'
  width: number
  depth: number
  isOn: boolean
  liveValues: Record<string, unknown>
  selected: boolean
  hovered: boolean
  theme: CanvasTheme
}

/**
 * 2D 建筑平面图俯视矢量图例（覆盖内置家具/设备 + FR-2.4 未知类型通用兜底）。
 * 使用 Konva 原生几何，任意缩放无锯齿，并实时映射亮度/色温光晕、窗帘开合、空调冷暖色与门锁状态。
 */
export function ItemArtwork2D({
  svg = false,
  viewportScale,
  typeKey,
  kind,
  width,
  depth,
  isOn,
  liveValues,
  selected,
  hovered,
  theme,
}: ArtworkProps) {
  const { Circle, Line, Rect } = svg ? svgShapes : canvasShapes
  const stroke = selected ? theme.selection : isOn ? theme.deviceOn : hovered ? theme.selection : theme.deviceOff
  const strokeWidth = selected ? 2.2 : 1.2
  const w = width
  const d = depth

  const numVal = (key: string, fallback: number) => {
    const v = liveValues[key]
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback
  }

  // QR identity associations have no live readings. Show the device category
  // without reusing the simulator's "active" indicator.
  const sensor = mijiaSensorBase(typeKey)
  if (sensor) {
    // A tiny sensor stays recognisable at room scale. This symbol lives in
    // the hit layer only, the placement solver still uses the actual cm size.
    const scale = viewportScale && viewportScale > 0 ? viewportScale : 1
    const x = w / 2, y = d / 2, r = Math.max(svg ? 4 : 12 / scale, Math.min(w, d) / 2)
    const glyph = r * 0.6
    return (
      <>
        <Circle x={x} y={y} radius={r} fill="#fff" stroke={stroke} strokeWidth={strokeWidth / scale} />
        {sensor === 'sensor_th' ? (
          <>
            <Line points={[x, y-glyph, x, y+glyph*.5]} stroke="#0369a1" strokeWidth={glyph*.5} lineCap="round" />
            <Circle x={x} y={y+glyph*.5} radius={glyph*.52} fill="#0369a1" />
          </>
        ) : sensor === 'sensor_lux' ? (
          <>
            <Circle x={x} y={y} radius={glyph*.55} fill="#b45309" />
            {[0,1,2,3,4,5,6,7].map(n => {
              const dx = Math.cos(n*Math.PI/4)*glyph, dy = Math.sin(n*Math.PI/4)*glyph
              return <Line key={n} points={[x+dx*.78,y+dy*.78,x+dx,y+dy]} stroke="#b45309" strokeWidth={glyph*.23} />
            })}
          </>
        ) : sensor === 'sensor_pir' ? (
          <>
            <Circle x={x} y={y-glyph*.52} radius={glyph*.5} fill="#be123c" />
            <Rect x={x-glyph*.77} y={y+glyph*.1} width={glyph*1.54} height={glyph*.82} cornerRadius={glyph*.38} fill="#be123c" />
          </>
        ) : (
          <>
            <Rect x={x-glyph*.84} y={y-glyph} width={glyph*.86} height={glyph*2} cornerRadius={glyph*.2} fill="#6d28d9" />
            <Rect x={x+glyph*.31} y={y-glyph*.8} width={glyph*.49} height={glyph*1.6} cornerRadius={glyph*.2} fill="#6d28d9" />
          </>
        )}
      </>
    )
  }
  switch (typeKey) {
    case 'sofa': {
      const arm = Math.min(20, w * 0.12)
      const back = Math.min(20, d * 0.28)
      return (
        <>
          <Rect width={w} height={d} cornerRadius={6} fill="#cbd5e1" stroke={stroke} strokeWidth={strokeWidth} />
          {/* 靠背 */}
          <Rect x={2} y={2} width={w - 4} height={back} cornerRadius={4} fill="#94a3b8" />
          {/* 左右扶手 */}
          <Rect x={2} y={back} width={arm} height={d - back - 2} cornerRadius={3} fill="#94a3b8" />
          <Rect x={w - arm - 2} y={back} width={arm} height={d - back - 2} cornerRadius={3} fill="#94a3b8" />
          {/* 三座坐垫分缝 */}
          <Line points={[w / 3, back + 2, w / 3, d - 3]} stroke="#64748b" strokeWidth={1} opacity={0.6} />
          <Line points={[(w * 2) / 3, back + 2, (w * 2) / 3, d - 3]} stroke="#64748b" strokeWidth={1} opacity={0.6} />
        </>
      )
    }

    case 'table':
      return (
        <>
          <Rect width={w} height={d} cornerRadius={8} fill="#d6c2a8" stroke={stroke} strokeWidth={strokeWidth} />
          <Rect x={6} y={6} width={w - 12} height={d - 12} cornerRadius={5} stroke="#9c7a54" strokeWidth={1} opacity={0.5} />
        </>
      )

    case 'bed': {
      const head = Math.min(18, d * 0.12)
      const pw = (w - 30) / 2
      const ph = Math.min(34, d * 0.2)
      return (
        <>
          <Rect width={w} height={d} cornerRadius={6} fill="#f1ece6" stroke={stroke} strokeWidth={strokeWidth} />
          {/* 床头板 */}
          <Rect x={2} y={2} width={w - 4} height={head} cornerRadius={3} fill="#a88b73" />
          {/* 双枕头 */}
          <Rect x={10} y={head + 6} width={pw} height={ph} cornerRadius={6} fill="#ffffff" stroke="#cbd5e1" strokeWidth={1} />
          <Rect x={20 + pw} y={head + 6} width={pw} height={ph} cornerRadius={6} fill="#ffffff" stroke="#cbd5e1" strokeWidth={1} />
          {/* 被子折线 */}
          <Rect x={4} y={head + ph + 14} width={w - 8} height={d - head - ph - 18} cornerRadius={4} fill="#bfdbfe" opacity={0.75} />
          <Line points={[4, head + ph + 28, w - 4, head + ph + 28]} stroke="#60a5fa" strokeWidth={1.2} />
        </>
      )
    }

    case 'wardrobe':
      return (
        <>
          <Rect width={w} height={d} cornerRadius={3} fill="#d7c4ae" stroke={stroke} strokeWidth={strokeWidth} />
          <Line points={[4, d / 2, w - 4, d / 2]} stroke="#8c6d4f" strokeWidth={1.2} dash={[6, 4]} />
          <Line points={[w / 2, 2, w / 2, d - 2]} stroke="#8c6d4f" strokeWidth={1.2} />
        </>
      )

    case 'desk':
      return (
        <>
          <Rect width={w} height={d} cornerRadius={4} fill="#d6b993" stroke={stroke} strokeWidth={strokeWidth} />
          {/* 显示器轮廓 */}
          <Rect x={w * 0.32} y={8} width={w * 0.36} height={8} cornerRadius={2} fill="#334155" />
          {/* 键盘轮廓 */}
          <Rect x={w * 0.36} y={24} width={w * 0.28} height={10} cornerRadius={2} fill="#94a3b8" />
        </>
      )

    case 'ceiling_light':
    case 'lamp':
    case 'desk_lamp':
    case 'mijia_desk_lamp':
    case 'homekit_desk_lamp': {
      const r = Math.min(w, d) / 2
      const brightness = numVal('brightness', isOn ? 70 : 0)
      const colorTemp = numVal('color_temp', 4000)
      const glowHex = colorTempToHex(colorTemp)
      const glowAlpha = isOn ? Math.max(0.18, (brightness / 100) * 0.55) : 0
      return (
        <>
          {isOn ? (
            <Circle x={w / 2} y={d / 2} radius={r * 2.2} fill={glowHex} opacity={glowAlpha} listening={false} />
          ) : null}
          <Circle
            x={w / 2}
            y={d / 2}
            radius={r}
            fill={isOn ? glowHex : '#e2e8f0'}
            stroke={stroke}
            strokeWidth={strokeWidth}
          />
          <Circle x={w / 2} y={d / 2} radius={r * 0.45} fill={isOn ? '#ffffff' : '#cbd5e1'} />
        </>
      )
    }

    case 'light_strip': {
      const brightness = numVal('brightness', isOn ? 50 : 0)
      const glowHex = colorTempToHex(numVal('color_temp', 3200))
      return (
        <>
          {isOn ? (
            <Rect
              x={-6}
              y={-8}
              width={w + 12}
              height={d + 16}
              cornerRadius={8}
              fill={glowHex}
              opacity={Math.max(0.2, (brightness / 100) * 0.5)}
              listening={false}
            />
          ) : null}
          <Rect width={w} height={d} cornerRadius={4} fill={isOn ? glowHex : '#cbd5e1'} stroke={stroke} strokeWidth={strokeWidth} />
        </>
      )
    }

    case 'ac': {
      const mode = typeof liveValues.mode === 'string' ? liveValues.mode : 'cool'
      const accent = !isOn ? '#94a3b8' : mode === 'heat' ? '#f97316' : mode === 'fan' ? '#10b981' : '#38bdf8'
      return (
        <>
          <Rect width={w} height={d} cornerRadius={4} fill="#f8fafc" stroke={stroke} strokeWidth={strokeWidth} />
          <Line points={[6, d - 6, w - 6, d - 6]} stroke={accent} strokeWidth={3} lineCap="round" />
          <Circle x={w - 10} y={7} radius={3} fill={accent} />
        </>
      )
    }

    case 'curtain':
    case 'smart_window': {
      const pos = Math.max(0, Math.min(100, numVal('position', 0)))
      // pos=0 全关（两片满宽），pos=100 全开（收到两侧各 15%）
      const closedFrac = 1 - (pos / 100) * 0.72
      const panelW = (w / 2) * closedFrac
      const fill = typeKey === 'curtain' ? '#e2d9ce' : '#bae6fd'
      return (
        <>
          <Rect width={w} height={d} cornerRadius={2} fill="rgba(148,163,184,0.18)" stroke={stroke} strokeWidth={1} dash={[4, 3]} />
          <Rect x={0} y={0} width={panelW} height={d} cornerRadius={2} fill={fill} stroke={stroke} strokeWidth={strokeWidth} />
          <Rect x={w - panelW} y={0} width={panelW} height={d} cornerRadius={2} fill={fill} stroke={stroke} strokeWidth={strokeWidth} />
        </>
      )
    }

    case 'fan': {
      const r = Math.min(w, d) / 2
      return (
        <>
          <Circle x={w / 2} y={d / 2} radius={r} fill={isOn ? '#e0f2fe' : '#f1f5f9'} stroke={stroke} strokeWidth={strokeWidth} />
          <Line points={[w / 2 - r * 0.6, d / 2, w / 2 + r * 0.6, d / 2]} stroke={isOn ? '#0284c7' : '#64748b'} strokeWidth={2.5} lineCap="round" />
          <Line points={[w / 2, d / 2 - r * 0.6, w / 2, d / 2 + r * 0.6]} stroke={isOn ? '#0284c7' : '#64748b'} strokeWidth={2.5} lineCap="round" />
          <Circle x={w / 2} y={d / 2} radius={3.5} fill="#334155" />
        </>
      )
    }

    case 'smart_tv':
      return (
        <>
          <Rect width={w} height={d} cornerRadius={3} fill="#1e293b" stroke={stroke} strokeWidth={strokeWidth} />
          <Rect x={4} y={3} width={w - 8} height={d - 6} cornerRadius={2} fill={isOn ? '#38bdf8' : '#0f172a'} opacity={isOn ? 0.85 : 1} />
        </>
      )

    case 'smart_lock': {
      const locked = liveValues.locked !== false
      return (
        <>
          <Rect width={w} height={d} cornerRadius={4} fill="#1e293b" stroke={stroke} strokeWidth={strokeWidth} />
          <Circle x={w / 2} y={d / 2} radius={Math.min(w, d) * 0.28} fill={locked ? '#22c55e' : '#ef4444'} />
        </>
      )
    }

    case 'humidifier':
    case 'purifier': {
      const r = Math.min(w, d) / 2
      return (
        <>
          <Rect width={w} height={d} cornerRadius={r * 0.45} fill="#f8fafc" stroke={stroke} strokeWidth={strokeWidth} />
          <Circle x={w / 2} y={d / 2} radius={r * 0.52} stroke={isOn ? '#10b981' : '#94a3b8'} strokeWidth={2} />
          <Circle x={w / 2} y={d / 2} radius={r * 0.18} fill={isOn ? '#10b981' : '#cbd5e1'} />
        </>
      )
    }

    case 'smart_plug':
    case 'sensor_th':
    case 'sensor_lux':
    case 'sensor_pir':
    case 'door_sensor': {
      const r = Math.max(5, Math.min(w, d) / 2)
      const active = isOn || liveValues.occupied === true || liveValues.open === true
      return (
        <>
          <Circle x={w / 2} y={d / 2} radius={r} fill="#ffffff" stroke={stroke} strokeWidth={strokeWidth} />
          <Circle x={w / 2} y={d / 2} radius={r * 0.42} fill={active ? '#22c55e' : '#38bdf8'} />
        </>
      )
    }

    default:
      // FR-2.4：运行时新建的未知自定义类型通用兜底
      return (
        <Rect
          width={w}
          height={d}
          cornerRadius={4}
          fill={isOn ? theme.deviceOnGlow : kind === 'device' ? theme.deviceFill : theme.furnitureFill}
          stroke={stroke}
          strokeWidth={strokeWidth}
        />
      )
  }
}
