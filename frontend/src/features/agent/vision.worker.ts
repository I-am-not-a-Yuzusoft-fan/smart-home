import { recognize, inferredWidth } from './vision.ts'
self.onmessage = ({ data }) => {
  try {
    const { width, source } = data.width
      ? { width: data.width, source: data.source }
      : inferredWidth(data.raster, data.anchors.slice(0, 12))
    const visual = recognize(data.raster, width)
    self.postMessage({ visual: { ...visual, source, width } })
  } catch (e) {
    self.postMessage({ error: e instanceof Error ? e.message : '识图失败' })
  }
}
