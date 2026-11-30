import { deleteAssetBlob, loadAssetBlob, saveAssetBlob } from '../../lib/themeStore.ts'
import type { MascotMood } from './director.ts'

const EMOTIONS: MascotMood[] = ['中性', '不满', '害羞', '请求', '困惑', '惊讶']
const META_KEY = 'sakura_pack_meta'
const PORTRAIT_PREFIX = 'sakura_portrait:'

export type LoadedSakuraPack = {
  name: string
  source: 'indexeddb' | 'local-public'
  portraits: Partial<Record<MascotMood, string>>
}

type CharacterJson = {
  display_name?: string
  name?: string
  default_portrait?: string
  portrait?: {
    default?: string
    expressions?: Record<string, string>
  }
  emotion_mapping?: Record<string, string>
  emotion_portraits?: Record<string, string>
}

/**
 * 从用户选中的本地 sakura/ 文件夹（包含 character.json 与 portraits/*.png）导入到 IndexedDB。
 * 商业/游戏素材仅存放在用户浏览器本地 IndexedDB，绝不上传服务端、绝不入 Git。
 */
export async function importSakuraFolder(files: FileList | File[]): Promise<LoadedSakuraPack> {
  const list = Array.from(files)
  const byRelative = new Map<string, File>()
  const byBase = new Map<string, File>()

  for (const f of list) {
    const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name
    const norm = rel.replace(/\\/g, '/').replace(/^[^/]+\//, '')
    byRelative.set(norm.toLowerCase(), f)
    byBase.set(f.name.toLowerCase(), f)
  }

  const charFile = byRelative.get('character.json') ?? byBase.get('character.json')
  let meta: CharacterJson = {}
  if (charFile) {
    try {
      meta = JSON.parse(await charFile.text()) as CharacterJson
    } catch {
      meta = {}
    }
  }

  const mapping =
    meta.portrait?.expressions ??
    meta.emotion_mapping ??
    meta.emotion_portraits ?? {
      中性: 'portraits/A020.png',
      不满: 'portraits/A140.png',
      害羞: 'portraits/A081.png',
      请求: 'portraits/I180.png',
      困惑: 'portraits/A070.png',
      惊讶: 'portraits/A150.png',
    }

  const portraits: Partial<Record<MascotMood, string>> = {}
  let matchedCount = 0

  for (const mood of EMOTIONS) {
    const targetPath = mapping[mood]
    if (!targetPath) continue
    const clean = targetPath.replace(/^\.\//, '').toLowerCase()
    const base = clean.split('/').pop() ?? clean
    const file = byRelative.get(clean) ?? byBase.get(base)
    if (file) {
      await saveAssetBlob(PORTRAIT_PREFIX + mood, file)
      portraits[mood] = URL.createObjectURL(file)
      matchedCount++
    }
  }

  if (matchedCount === 0) {
    throw new Error('未在所选目录中找到可识别的立绘图片（请确认目录包含 character.json 或 portraits/*.png）')
  }

  const name = meta.display_name || meta.name || '本地角色包'
  await saveAssetBlob(META_KEY, new Blob([JSON.stringify({ name })], { type: 'application/json' }))

  return { name, source: 'indexeddb', portraits }
}

/**
 * 加载已导入的本地立绘包：优先读 IndexedDB；若未导入，则静默探测 .gitignore 的 /mascots/local/sakura/character.json。
 */
export async function loadSakuraPack(): Promise<LoadedSakuraPack | null> {
  if (typeof indexedDB !== 'undefined') {
    try {
      const metaBlob = await loadAssetBlob(META_KEY)
      if (metaBlob) {
        const meta = JSON.parse(await metaBlob.text()) as { name?: string }
        const portraits: Partial<Record<MascotMood, string>> = {}
        let count = 0
        for (const mood of EMOTIONS) {
          const blob = await loadAssetBlob(PORTRAIT_PREFIX + mood)
          if (blob) {
            portraits[mood] = URL.createObjectURL(blob)
            count++
          }
        }
        if (count > 0) {
          return { name: meta.name || '本地角色包', source: 'indexeddb', portraits }
        }
      }
    } catch {
      // ignore IndexedDB errors
    }
  }

  // 静默探测本地开发者放置的 /mascots/local/sakura/character.json（.gitignore 忽略）
  try {
    const res = await fetch('/mascots/local/sakura/character.json', { cache: 'no-store' })
    if (res.ok) {
      const meta = (await res.json()) as CharacterJson
      const mapping = meta.portrait?.expressions ?? meta.emotion_mapping ?? meta.emotion_portraits ?? {}
      const portraits: Partial<Record<MascotMood, string>> = {}
      let count = 0
      for (const mood of EMOTIONS) {
        const rel = mapping[mood]
        if (rel) {
          portraits[mood] = `/mascots/local/sakura/${rel.replace(/^\.\//, '')}`
          count++
        }
      }
      if (count > 0) {
        return { name: meta.display_name || meta.name || 'Sakura', source: 'local-public', portraits }
      }
    }
  } catch {
    // fallback to built-in original SVG mascot
  }

  return null
}

export async function clearSakuraPack(): Promise<void> {
  await deleteAssetBlob(META_KEY).catch(() => {})
  await Promise.all(EMOTIONS.map((m) => deleteAssetBlob(PORTRAIT_PREFIX + m).catch(() => {})))
}

/** 释放由 IndexedDB 生成的 blob: Object URL，防止内存泄漏。 */
export function revokeSakuraPack(pack: LoadedSakuraPack | null): void {
  if (!pack || pack.source !== 'indexeddb') return
  for (const url of Object.values(pack.portraits)) {
    if (url && url.startsWith('blob:')) {
      URL.revokeObjectURL(url)
    }
  }
}
