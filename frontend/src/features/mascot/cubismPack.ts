import { randomId } from '../../lib/randomId.ts'
import { deleteAssetBlob, loadAssetBlob, saveAssetBlob } from '../../lib/themeStore.ts'
import type { Cubism4ModelSettings } from 'pixi-live2d-display/cubism4'

type Manifest = ConstructorParameters<typeof Cubism4ModelSettings>[0]
export type CubismPack = {
  id: string
  name: string
  manifest: Manifest
  files: Map<string, Blob>
}

const customKey = 'cubism:import:v1'
const builtinKey = 'cubism:yoruno:v1'
export const clearCubism = () => deleteAssetBlob(customKey)
export const loadCubism = () => loadAssetBlob<CubismPack>(customKey)
export const saveCubism = (pack: CubismPack) => saveAssetBlob(customKey, pack)

export function localPath(path: string) {
  const clean = path.replaceAll('\\', '/').replace(/^(\.\/)+/, '')
  if (!clean || clean.startsWith('/') || /[:?#]/.test(clean) || clean.split('/').includes('..')) {
    throw new Error('模型资源必须位于模型目录内')
  }
  return clean
}

export function pickManifest(files: File[]) {
  const entries = files.filter(f => /\.model3\.json$/i.test(f.name))
  if (entries.length !== 1) throw new Error('请选择只包含一个 .model3.json 的 Live2D 模型文件夹')
  return entries[0]
}

export async function readFolder(files: File[], Settings: typeof Cubism4ModelSettings): Promise<CubismPack> {
  const entry = pickManifest(files)
  const path = (f: File) => (f.webkitRelativePath || f.name).replaceAll('\\', '/')
  const base = path(entry).slice(0, -entry.name.length)
  const byPath = new Map(files.map(f => [path(f), f]))
  const manifest = { ...JSON.parse(await entry.text()), url: 'local/' + entry.name }
  const settings = new Settings(manifest)
  const assets = new Map<string, Blob>()
  for (const ref of new Set(settings.getDefinedFiles())) {
    const file = byPath.get(base + localPath(ref))
    if (!file?.size) throw new Error('模型缺少文件：' + ref)
    if (ref.toLowerCase().endsWith('.json')) JSON.parse(await file.text())
    // 保存文件内容，避免缓存依赖原文件路径及后续访问权限。
    assets.set(ref, new Blob([await file.arrayBuffer()], { type: file.type }))
  }
  const name = entry.name.replace(/\.model3\.json$/i, '')
  const folders = base.split('/').filter(Boolean)
  const folder = folders.at(-1)
  const label = folder?.toLowerCase() === 'live2d' ? folders.at(-2) : folder
  return { id: randomId(), name: name === 'model' ? label || '本地 Live2D' : name, manifest, files: assets }
}

let builtin: Promise<CubismPack> | undefined
export function loadBuiltin(Settings: typeof Cubism4ModelSettings) {
  return builtin ??= readBuiltin(Settings).catch(error => {
    builtin = undefined
    throw error
  })
}

async function readBuiltin(Settings: typeof Cubism4ModelSettings): Promise<CubismPack> {
  const saved = await loadAssetBlob<CubismPack>(builtinKey).catch(() => null)
  if (saved) return saved
  const url = '/yoruno/model.model3.json'
  const manifest = { ...await (await fetch(url)).json(), url }
  const settings = new Settings(manifest)
  const files = new Map<string, Blob>()
  await Promise.all(Array.from(new Set(settings.getDefinedFiles()), async ref => {
    const response = await fetch('/yoruno/' + localPath(ref))
    if (!response.ok || response.headers.get('content-type')?.includes('text/html')) throw new Error('缺少 ' + ref)
    files.set(ref, await response.blob())
  }))
  const pack = { id: 'builtin', name: '夜乃樱', manifest, files }
  void saveAssetBlob(builtinKey, pack).catch(() => {})
  return pack
}
