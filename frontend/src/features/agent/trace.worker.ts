import { tracePlan, type Raster } from './trace.ts'

self.onmessage = ({ data }: MessageEvent<{ raster: Raster; scale: number; cutoff: number }>) => {
  try {
    self.postMessage({ trace: tracePlan(data.raster, data.scale, data.cutoff) })
  } catch (e) {
    self.postMessage({ error: e instanceof Error ? e.message : '无法描图，请重试。' })
  }
}
