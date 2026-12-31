import { recognize, inferredWidth } from './vision.ts'
import { detectFurnitureBlobs } from './trace.ts'
self.onmessage = ({ data }) => {
  try {
    const { width, source } = data.width
      ? { width: data.width, source: data.source }
      : inferredWidth(data.raster, data.anchors.slice(0, 12))
    const visual = recognize(data.raster, width)
    const { left, top } = visual.bounds
    const objects = data.objects
      ? detectFurnitureBlobs(
          data.raster,
          visual.walls.map((w) => ({
            ...w,
            ax: w.ax + left,
            bx: w.bx + left,
            ay: w.ay + top,
            by: w.by + top,
          })),
          visual.ratio,
          visual.cutoff,
        ).map(({ name, typeKey, x, y, rotation }) => ({ name, typeKey, x: x - left, y: y - top, rotation }))
      : undefined
    self.postMessage({ visual: { ...visual, source, width, objects } })
  } catch (e) {
    self.postMessage({ error: e instanceof Error ? e.message : '识图失败' })
  }
}
