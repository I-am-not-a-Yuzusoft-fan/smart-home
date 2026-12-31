import type { ImportItem } from './client.ts'
import { readBundle, bundleWidth, combine, widthFrom, wallTypes } from './importDraft.ts'
import type { Visual } from './vision.ts'
import { readRaster } from './raster.ts'

export async function prepareFiles(files: File[], prompt: string, version: number, signal: AbortSignal) {
  const image = files.find((f) => /image\/(png|jpeg)/.test(f.type))
  const json = files.find((f) => /\.json$/i.test(f.name))
  if (!files.length || Number(!!image) + Number(!!json) !== files.length || (image && image === json))
    throw Error('请选择一张 PNG/JPEG、一份 JSON，或两者各一份。')
  if (json && json.size > 524288) throw Error('JSON 文件不能超过 512 KB。')
  const bundle = json ? readBundle(await json.text()) : undefined
  let visual: (Visual & { source: string; width: number; objects?: ImportItem[] }) | undefined

  if (image) {
    const precise = bundleWidth(bundle)
    const width = precise ?? widthFrom(prompt)
    const anchors =
      bundle?.items.filter((i) => wallTypes.has(i.typeKey)).map(({ x, y, rotation }) => ({ x, y, rotation })) ?? []
    const raster = await readRaster(image)
    signal.throwIfAborted()
    visual = await new Promise<Visual & { source: string; width: number }>((resolve, reject) => {
      const worker = new Worker(new URL('./vision.worker.ts', import.meta.url), { type: 'module' })
      const timeout = window.setTimeout(() => {
        close()
        reject(Error('识图超时，请裁剪为单层户型后重试。'))
      }, 15000)
      const close = () => {
        window.clearTimeout(timeout)
        worker.terminate()
        signal.removeEventListener('abort', abort)
      }
      const abort = () => {
        close()
        reject(Error('已取消'))
      }
      signal.addEventListener('abort', abort, { once: true })
      worker.onmessage = ({ data }) => {
        close()
        if (data.visual) resolve(data.visual)
        else reject(Error(data.error))
      }
      worker.onerror = () => {
        close()
        reject(Error('无法启动本机识图。'))
      }
      worker.postMessage(
        {
          raster,
          width,
          anchors,
          objects: !bundle && /识别.*家具|图中家具|图上的家具/.test(prompt),
          source: precise ? '户型 JSON' : '指定总宽',
        },
        [raster.data.buffer],
      )
    })
  }
  const task = combine(version, bundle, visual)
  if (visual?.objects) {
    task.draft.items = visual.objects
    task.summary += ' 根据轮廓识别到 ' + visual.objects.length + ' 件候选家具，请核对类型和位置。'
  }
  return { ...task, visual }
}
