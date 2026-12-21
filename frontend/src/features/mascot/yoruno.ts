import type { MascotMood } from './director.ts'

// A short grace period keeps quick theme switches cheap without permanently
// retaining 74 decoded images when the mascot is disabled.
let users = 0
let eviction: number | undefined
let core: Promise<void> | undefined
function loadCore() {
  return core ??= new Promise<void>((resolve, reject) => {
    if ((window as { Live2DCubismCore?: unknown }).Live2DCubismCore) {
      resolve()
      return
    }
    const script = document.createElement('script')
    script.src = '/yoruno/live2dcubismcore.min.js'
    script.onload = () => {
      if ((window as { Live2DCubismCore?: unknown }).Live2DCubismCore) {
        resolve()
        return
      }
      // 防止 Vite SPA 回退返回 200 HTML 时把失败结果永久缓存为已加载
      core = undefined
      script.remove()
      reject(new Error('Cubism Core 未正确导出'))
    }
    script.onerror = () => {
      core = undefined
      script.remove()
      reject(new Error('Cubism Core 加载失败'))
    }
    document.head.append(script)
  })
}

type Pose = { mood: MascotMood; speaking: boolean; nodTick: number }
const expressions: Record<MascotMood, string> = {
  中性: '中性', 不满: '难过', 害羞: '开心', 请求: '害羞', 困惑: '困惑', 惊讶: '惊讶',
}

export async function mountYoruno(canvas: HTMLCanvasElement, pose: () => Pose, signal: AbortSignal, fail: (e: unknown) => void) {
  await loadCore()
  const [{ Renderer, utils }, { Live2DModel, Cubism4InternalModel }] = await Promise.all([
    import('pixi.js'), import('pixi-live2d-display/cubism4'),
  ])
  if (signal.aborted) return
  clearTimeout(eviction)
  users++
  const release = () => {
    if (--users) return
    eviction = window.setTimeout(() => {
      for (const [url, texture] of Object.entries(utils.TextureCache)) {
        if (url.startsWith('/yoruno/') || url.startsWith(location.origin + '/yoruno/')) {
          texture.destroy(true)
        }
      }
    }, 30000)
  }
  const model = await Live2DModel.from('/yoruno/model.model3.json', { autoUpdate: false, autoInteract: false })
    .catch(error => { release(); throw error })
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
      if (previous !== expression) {
        previous = expression
        void model.expression(expression).catch((err) => {
          console.debug('夜乃樱表情切换跳过', expression, err)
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
