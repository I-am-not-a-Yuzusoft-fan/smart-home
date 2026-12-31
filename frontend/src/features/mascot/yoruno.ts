import type { MascotMood } from './director.ts'

import { loadBuiltin, readFolder, saveCubism, type CubismPack } from './cubismPack.ts'

const coreSources = [
  '/yoruno/live2dcubismcore.min.js',
  'https://cubism.live2d.com/sdk-web/cubismcore/live2dcubismcore.min.js',
]

function loadScript(src: string) {
  return new Promise<void>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = src
    script.crossOrigin = 'anonymous'
    script.onload = () => {
      if ((window as { Live2DCubismCore?: unknown }).Live2DCubismCore) {
        resolve()
        return
      }
      // 防止 SPA 回退返回 200 HTML 时把失败结果永久缓存为已加载
      script.remove()
      reject(new Error('Cubism Core 未正确导出'))
    }
    script.onerror = () => {
      script.remove()
      reject(new Error('Cubism Core 加载失败'))
    }
    document.head.append(script)
  })
}

let core: Promise<void> | undefined
function loadCore() {
  if ((window as { Live2DCubismCore?: unknown }).Live2DCubismCore) {
    return Promise.resolve()
  }
  return core ??= (async () => {
    let lastError: unknown
    for (const src of coreSources) {
      try {
        await loadScript(src)
        return
      } catch (err) {
        lastError = err
      }
    }
    core = undefined
    throw lastError instanceof Error ? lastError : new Error('Cubism Core 加载失败')
  })()
}

type Pose = { mood: MascotMood; speaking: boolean; nodTick: number }
const expressions: Record<MascotMood, string> = {
  中性: '中性', 不满: '难过', 害羞: '开心', 请求: '害羞', 困惑: '困惑', 惊讶: '惊讶',
}

// 同一份模型短时间重挂载时复用已解码的 Pixi 纹理。换包时各自释放资源。
const resources = new WeakMap<CubismPack, { urls: Map<string, string>; users: number; timer?: number }>()

async function openModel(pack?: CubismPack) {
  await loadCore()
  const [{ utils }, { Live2DModel, Cubism4ModelSettings }] = await Promise.all([
    import('pixi.js'), import('pixi-live2d-display/cubism4'),
  ])
  const source = pack ?? await loadBuiltin(Cubism4ModelSettings)
  const settings = new Cubism4ModelSettings(structuredClone(source.manifest))
  let entry = resources.get(source)
  if (!entry) {
    entry = { urls: new Map(), users: 0 }
    for (const [path, file] of source.files) entry.urls.set(path, URL.createObjectURL(file))
    resources.set(source, entry)
  }
  const cache = entry
  clearTimeout(cache.timer)
  cache.users++
  settings.resolveURL = path => {
    const url = cache.urls.get(path)
    if (!url) throw new Error('未找到模型资源：' + path)
    return url
  }
  const release = () => {
    if (--cache.users) return
    cache.timer = window.setTimeout(() => {
      for (const url of cache.urls.values()) {
        utils.TextureCache[url]?.destroy(true)
        URL.revokeObjectURL(url)
      }
      resources.delete(source)
    }, 30000)
  }
  try {
    const model = await Live2DModel.from(settings, { autoUpdate: false, autoInteract: false })
    return { model, release, settings }
  } catch (error) {
    release()
    throw error
  }
}

export async function importCubism(files: File[]) {
  await loadCore()
  const { Cubism4ModelSettings } = await import('pixi-live2d-display/cubism4')
  const pack = await readFolder(files, Cubism4ModelSettings)
  // 验证 moc3 与纹理能实际解码，成功后才替换上次可用的缓存。
  const { model, release } = await openModel(pack)
  model.destroy()
  release()
  await saveCubism(pack)
  return pack
}

export async function mountYoruno(canvas: HTMLCanvasElement, pose: () => Pose, signal: AbortSignal, fail: (e: unknown) => void, pack?: CubismPack) {
  const { Renderer } = await import('pixi.js')
  if (signal.aborted) return
  const { model, release, settings } = await openModel(pack)
  const { Cubism4InternalModel } = await import('pixi-live2d-display/cubism4')
  if (signal.aborted) release()
  else signal.addEventListener('abort', release, { once: true })
  // Pixi caches textures across mounts. Release this renderer's GPU resources on teardown.
  if (signal.aborted) {
    model.destroy()
    return
  }
  signal.addEventListener('abort', () => model.destroy(), { once: true })
  const renderer = new Renderer({ view: canvas, width: 160, height: 200, resolution: 2, backgroundAlpha: 0 })
  signal.addEventListener('abort', () => renderer.destroy(false), { once: true })
  renderer.plugins.interaction.useTicker = false
  canvas.addEventListener('webglcontextlost', fail, { signal })
  model.anchor.set(0.5, 0)
  model.scale.set(Math.min(160 / model.width, 200 / model.height))
  model.position.set(80, (200 - model.height) / 2)
  const rig = model.internalModel
  let pitch = 0
  if (rig instanceof Cubism4InternalModel) {
    rig.on('beforeModelUpdate', () => rig.coreModel.addParameterValueById('ParamAngleY', pitch))
  }
  let x = 0, y = 0, moved = false
  window.addEventListener('pointermove', e => {
    x = e.clientX
    y = e.clientY
    moved = true
  }, { passive: true, signal })
  let last = 0, activeUntil = 0, nodStart = -1000, tick = 0
  let previous = ''
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  let frame = 0
  function render(now: number) {
    if (signal.aborted || document.hidden) return
    try {
      const state = pose()
      if (tick !== state.nodTick) {
        tick = state.nodTick
        nodStart = now
      }
      const expression = expressions[state.mood]
      if (previous !== expression && settings.expressions?.some(e => e.Name === expression)) {
        previous = expression
        void model.expression(expression).catch((err) => {
          console.debug('Live2D 表情切换跳过', expression, err)
        })
      }
      if (moved && !reduced.matches) activeUntil = now + 600
      const interactive = now < activeUntil || now - nodStart < 600 || state.speaking
      if (now - last >= (reduced.matches ? 125 : interactive ? 32 : 65)) {
        if (moved && !reduced.matches) {
          moved = false
          const rect = canvas.getBoundingClientRect()
          model.internalModel.focusController.focus(
            Math.tanh((x - rect.left - rect.width / 2) / 400) * 0.65,
            Math.tanh((rect.top + rect.height / 3 - y) / 350) * 0.5,
          )
        }
        pitch = reduced.matches ? 0 : -12 * Math.sin(Math.min(1, (now - nodStart) / 450) * Math.PI)
        model.update(Math.min(now - last, 125))
        renderer.render(model)
        last = now
      }
      frame = requestAnimationFrame(render)
    } catch (error) {
      fail(error)
    }
  }
  document.addEventListener('visibilitychange', () => {
    cancelAnimationFrame(frame)
    if (!document.hidden) frame = requestAnimationFrame(render)
  }, { signal })
  signal.addEventListener('abort', () => cancelAnimationFrame(frame), { once: true })
  // 即使在后台标签页挂载也先绘制一帧，避免切回前景前画布空白
  model.update(0)
  renderer.render(model)
  render(performance.now())
}
