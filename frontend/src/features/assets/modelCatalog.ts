import type { ItemType } from '../../api/client.ts'

export type ModelSpec = {
  /** 'glb' 使用 CC0 Kenney 模型并按包围盒归一化；'procedural' 使用精细程序化复合网格或通用兜底 */
  strategy: 'glb' | 'procedural'
  glbUrl?: string
  /** 修正开源 GLB 默认朝向的偏航角（度），声明式配置而非写死在渲染组件中 */
  yawDeg: number
  /** 3D 默认高度（米），用于包围盒缩放或程序化高度 */
  heightM: number
  /** 基础配色（程序化组件与兜底使用） */
  color: string
  accentColor?: string
}

/**
 * 声明式 3D 模型清单（遵循 #21 / #75 约定：由清单声明 glbUrl / yaw / height）。
 * - 静态大件家具优先使用 CC0 Kenney Furniture Kit .glb（总计 < 100 KB）
 * - 动态可控智能家电与传感器使用精细程序化复合模型以直接驱动实时光效/动画
 * - 任意运行时新建的自定义 typeKey（FR-2.4）自动回落到通用兜底配置
 */
export const MODEL_MANIFEST: Record<string, ModelSpec> = {
  // CC0 Kenney Furniture Kit GLB 家具
  sofa: { strategy: 'glb', glbUrl: '/models/sofa.glb', yawDeg: 0, heightM: 0.82, color: '#7c8ea6' },
  table: { strategy: 'glb', glbUrl: '/models/table.glb', yawDeg: 0, heightM: 0.46, color: '#b08968' },
  desk: { strategy: 'glb', glbUrl: '/models/desk.glb', yawDeg: 0, heightM: 0.76, color: '#c49a6c' },
  wardrobe: { strategy: 'glb', glbUrl: '/models/wardrobe.glb', yawDeg: 0, heightM: 2.05, color: '#d4c3b0' },
  lamp: { strategy: 'glb', glbUrl: '/models/lamp.glb', yawDeg: 0, heightM: 0.55, color: '#f3d5a5', accentColor: '#ffcf7d' },

  // 精细程序化家具与动态可控智能家电
  bed: { strategy: 'procedural', yawDeg: 0, heightM: 0.58, color: '#e8dfd5', accentColor: '#9fb4c7' },
  ceiling_light: { strategy: 'procedural', yawDeg: 0, heightM: 0.08, color: '#f8fafc', accentColor: '#fde68a' },
  desk_lamp: { strategy: 'procedural', yawDeg: 0, heightM: 0.44, color: '#334155', accentColor: '#fde68a' },
  mijia_desk_lamp: { strategy: 'procedural', yawDeg: 0, heightM: 0.44, color: '#f8fafc', accentColor: '#fde68a' },
  homekit_desk_lamp: { strategy: 'procedural', yawDeg: 0, heightM: 0.44, color: '#f8fafc', accentColor: '#fde68a' },
  light_strip: { strategy: 'procedural', yawDeg: 0, heightM: 0.05, color: '#e2e8f0', accentColor: '#f59e0b' },
  ac: { strategy: 'procedural', yawDeg: 0, heightM: 0.34, color: '#f1f5f9', accentColor: '#38bdf8' },
  fan: { strategy: 'procedural', yawDeg: 0, heightM: 1.15, color: '#e2e8f0', accentColor: '#64748b' },
  curtain: { strategy: 'procedural', yawDeg: 0, heightM: 2.35, color: '#e5ddd3', accentColor: '#b8a99a' },
  smart_window: { strategy: 'procedural', yawDeg: 0, heightM: 1.25, color: '#cbd5e1', accentColor: '#38bdf8' },
  smart_lock: { strategy: 'procedural', yawDeg: 0, heightM: 0.28, color: '#1e293b', accentColor: '#22c55e' },
  humidifier: { strategy: 'procedural', yawDeg: 0, heightM: 0.42, color: '#f8fafc', accentColor: '#38bdf8' },
  purifier: { strategy: 'procedural', yawDeg: 0, heightM: 0.62, color: '#f1f5f9', accentColor: '#34d399' },
  smart_tv: { strategy: 'procedural', yawDeg: 0, heightM: 0.85, color: '#0f172a', accentColor: '#38bdf8' },
  smart_plug: { strategy: 'procedural', yawDeg: 0, heightM: 0.14, color: '#f8fafc', accentColor: '#22c55e' },
  sensor_th: { strategy: 'procedural', yawDeg: 0, heightM: 0.1, color: '#f8fafc', accentColor: '#38bdf8' },
  sensor_lux: { strategy: 'procedural', yawDeg: 0, heightM: 0.1, color: '#f8fafc', accentColor: '#facc15' },
  sensor_pir: { strategy: 'procedural', yawDeg: 0, heightM: 0.12, color: '#f8fafc', accentColor: '#fb7185' },
  door_sensor: { strategy: 'procedural', yawDeg: 0, heightM: 0.1, color: '#f8fafc', accentColor: '#a78bfa' },
}

/**
 * 解析任意 ItemType 的 3D 模型策略；对运行时新增的未知 typeKey（FR-2.4）自动提供程序化兜底。
 */
export function resolveModelSpec(type?: Pick<ItemType, 'key' | 'kind' | 'mount'> | null, fallbackKey?: string): ModelSpec {
  const key = type?.key ?? fallbackKey ?? ''
  if (key && MODEL_MANIFEST[key]) {
    return MODEL_MANIFEST[key]
  }
  if (type?.mount === 'ceiling') {
    return { strategy: 'procedural', yawDeg: 0, heightM: 0.12, color: '#f8fafc', accentColor: '#fde68a' }
  }
  if (type?.mount === 'wall') {
    return { strategy: 'procedural', yawDeg: 0, heightM: 0.3, color: '#cbd5e1', accentColor: '#60a5fa' }
  }
  return {
    strategy: 'procedural',
    yawDeg: 0,
    heightM: type?.kind === 'furniture' ? 0.72 : 0.36,
    color: type?.kind === 'furniture' ? '#c2b2a3' : '#94a3b8',
    accentColor: '#38bdf8',
  }
}
