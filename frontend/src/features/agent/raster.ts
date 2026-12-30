import { MAX_PIXELS, type Raster } from './trace.ts'

// Inspect the encoded dimensions before creating any bitmap. Do not rely on
// the extension, MIME supplied by the operating system or image metadata.
export function dimensions(bytes: Uint8Array): [number, number] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.length >= 24 && view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a &&
      view.getUint32(8) === 13 && view.getUint32(12) === 0x49484452) {
    return [view.getUint32(16), view.getUint32(20)]
  }
  if (bytes[0] === 255 && bytes[1] === 216) {
    // Read JPEG frame headers only. Never scan compressed data for markers.
    for (let i = 2; bytes[i] === 255 && i + 4 <= bytes.length;) {
      const marker = bytes[i + 1]
      if (marker === 255) { i++; continue }
      if (marker === 0xda || marker === 0xd9) break
      const length = view.getUint16(i + 2)
      if (length < 2 || i + 2 + length > bytes.length) break
      if ([0xc0, 0xc1, 0xc2].includes(marker) && length >= 8) {
        return [view.getUint16(i + 7), view.getUint16(i + 5)]
      }
      i += length + 2
    }
  }
  throw new Error('请选用清晰的 PNG 或 JPEG 户型图。')
}

export async function readRaster(file: File): Promise<Raster> {
  if (!file.size || file.size > 5 * 1024 * 1024) throw new Error('图片必须小于等于 5 MB。')
  const [w, h] = dimensions(new Uint8Array(await file.arrayBuffer()))
  if (Math.min(w, h) < 32 || Math.max(w, h) > 8192 || w * h > 16000000) {
    throw new Error('图像太小或过大。请先裁剪至 1600 万像素以内。')
  }
  const image = await createImageBitmap(file)
  try {
    const k = Math.min(1, 2400 / Math.max(image.width, image.height), Math.sqrt(MAX_PIXELS / (image.width * image.height)))
    const width = Math.floor(image.width * k), height = Math.floor(image.height * k)
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d')
    if (!context) throw new Error('此浏览器无法读取图像。')
    context.drawImage(image, 0, 0, width, height)
    return { width, height, data: context.getImageData(0, 0, width, height).data }
  } finally {
    image.close()
  }
}
