import { useEffect, useState } from 'react'
import type { RoomKind } from '../../api/client.ts'

export type TextureAssetKey = 'wood_living' | 'wood_bedroom' | 'tile_wet' | 'stone_balcony' | 'wall_plaster'

export type RoomTextureSpec = {
  key: TextureAssetKey
  url: string
  /** 2D Konva 纹理缩放比例（世界坐标为 cm） */
  patternScale2D: number
  /** 3D 重复密度（每米平铺次数） */
  repeatPerMeter3D: number
  /** 加载中或蓝图模式下的基础色调 */
  fallbackColor: string
}

const TEXTURE_SPECS: Record<TextureAssetKey, RoomTextureSpec> = {
  wood_living: {
    key: 'wood_living',
    url: '/textures/wood_living.jpg',
    patternScale2D: 0.34,
    repeatPerMeter3D: 0.65,
    fallbackColor: '#e9dcc9',
  },
  wood_bedroom: {
    key: 'wood_bedroom',
    url: '/textures/wood_bedroom.jpg',
    patternScale2D: 0.32,
    repeatPerMeter3D: 0.7,
    fallbackColor: '#dfc8ae',
  },
  tile_wet: {
    key: 'tile_wet',
    url: '/textures/tile_wet.jpg',
    patternScale2D: 0.28,
    repeatPerMeter3D: 0.85,
    fallbackColor: '#d9dfe6',
  },
  stone_balcony: {
    key: 'stone_balcony',
    url: '/textures/stone_balcony.jpg',
    patternScale2D: 0.3,
    repeatPerMeter3D: 0.75,
    fallbackColor: '#cfd5dc',
  },
  wall_plaster: {
    key: 'wall_plaster',
    url: '/textures/wall_plaster.jpg',
    patternScale2D: 0.4,
    repeatPerMeter3D: 0.5,
    fallbackColor: '#f3f1ec',
  },
}

/**
 * 按房间用途（RoomKind）映射 CC0 地面贴图。
 * 未命名房间默认使用浅色中性橡木（wood_living），无需用户额外配置。
 */
export function resolveRoomTextureSpec(kind?: RoomKind | string): RoomTextureSpec {
  switch (kind) {
    case 'bedroom':
      return TEXTURE_SPECS.wood_bedroom
    case 'kitchen':
    case 'bathroom':
      return TEXTURE_SPECS.tile_wet
    case 'balcony':
      return TEXTURE_SPECS.stone_balcony
    case 'living':
    case 'study':
    case 'hallway':
    default:
      return TEXTURE_SPECS.wood_living
  }
}

export function getWallTextureSpec(): RoomTextureSpec {
  return TEXTURE_SPECS.wall_plaster
}

// 只缓存完整图片，同一资源并发加载时共享请求，失败后允许下次重试。
const images = new Map<string, Promise<HTMLImageElement>>()

export async function readImage(url: string): Promise<HTMLImageElement> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await new Promise<HTMLImageElement>((resolve, reject) => {
        const img = new Image()
        img.decoding = 'async'
        img.onload = () => resolve(img)
        img.onerror = () => reject(new Error('图片读取失败'))
        img.src = url
      })
    } catch (error) {
      if (attempt >= 2) throw error
      await new Promise(resolve => setTimeout(resolve, 400 * (attempt + 1)))
    }
  }
}

export function textureImage(key: TextureAssetKey) {
  const previous = images.get(key)
  if (previous) return previous
  const image = readImage(TEXTURE_SPECS[key].url).catch(error => {
    images.delete(key)
    throw error
  })
  images.set(key, image)
  return image
}

export type TextureImages = Partial<Record<TextureAssetKey, HTMLImageElement>>

export function useFloorTextureImages(enabled: boolean, retry: number, includeWall: boolean) {
  const [loaded, setLoaded] = useState<TextureImages>({})
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!enabled) return
    let active = true
    setFailed(false)
    const keys: TextureAssetKey[] = ['wood_living', 'wood_bedroom', 'tile_wet', 'stone_balcony']
    if (includeWall) keys.push('wall_plaster')
    for (const key of keys) {
      void textureImage(key).then(image => {
        if (active) setLoaded(prev => prev[key] === image ? prev : { ...prev, [key]: image })
      }).catch(() => { if (active) setFailed(true) })
    }
    return () => { active = false }
  }, [enabled, retry, includeWall])
  return { loaded, failed: enabled && failed }
}
