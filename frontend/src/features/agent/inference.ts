import type { EditorContext } from './editorContext.ts'
import type { ButlerModelStatus } from '../../api/client.ts'
import type { Draft } from './client.ts'
import { dotTurns } from '../mascot/threadRecall.ts'
import { readRaster } from './raster.ts'

export type Inquiry = {
  canvas?: EditorContext
  prompt: string
  history: string[]
  draft?: Draft
  image?: string
  mode: 'agent' | 'dot'
}
export type Share = Partial<Record<'inventory' | 'memory' | 'image' | 'history' | 'canvas', boolean>>
export function inferInput(
  { prompt, mode, draft, history, image, target, canvas }: Inquiry & { target: ButlerModelStatus },
  share: Share,
) {
  if (!target.configured || (share.image && (!target.vision || !image))) throw Error('请核对模型及其视觉能力。')
  return {
    prompt,
    mode,
    draft,
    canvas: share.canvas ? canvas : undefined,
    consent: true,
    model: target.model,
    provider: target.provider,
    personal: target.personal,
    expectedKeyRevision: target.keyRevision,
    imageConsent: !!share.image,
    image: share.image ? image : undefined,
    history: share.history ? dotTurns(history, prompt, target.historyBytes) : undefined,
    inventory: !!share.inventory,
    memory: mode === 'dot' && !!share.memory,
  }
}
export type InferenceInput = ReturnType<typeof inferInput> & {
  editingRoutineId?: string
  editingPreview?: { token: string; draft: import('./client.ts').RoutineDraft }
  contextRoutineId?: string
  dialogue?: boolean
}
export type Proposal = {
  steps: number
  evidence?: { name: string; room?: string; readings: import('./client.ts').Reading[] }
} & (
  | { tool: 'routine'; routine: import('./client.ts').RoutineDraft; text?: string; plannedAt?: string }
  | {
      tool: 'reply'
      text: string
      plannedAt?: string
      clockReference?: { date: string; minute: number; clock: string }
      clockChoice?: { date: string; minute: number; clock: string }
    }
  | { tool: 'check_home' }
  | { tool: 'list_routines' }
  | { tool: 'task_result'; itemId?: string }
  | { tool: 'follow_result'; itemId?: string }
  | { tool: 'layout'; draft: Draft; text?: string }
  | { tool: 'remember'; text: string }
  | { tool: 'remind'; text: string; minute: number; date?: string }
  | ({ tool: 'switch'; itemId: string } & import('./client.ts').DeviceSetting)
  | { tool: 'inspect'; itemId: string }
  | { tool: 'move'; move: import('./client.ts').MoveRequest }
  | { tool: 'note'; itemId: string; text: string }
)

// No filenames or metadata. The preview uses precisely the JPEG sent to the API.
export async function thumbnail(file: File) {
  const r = await readRaster(file)
  const src = document.createElement('canvas')
  src.width = r.width
  src.height = r.height
  const source = src.getContext('2d')
  if (!source) throw Error('无法处理缩略图')
  source.putImageData(new ImageData(new Uint8ClampedArray(r.data), r.width, r.height), 0, 0)
  return canvasThumbnail(src)
}

export function canvasThumbnail(src: HTMLCanvasElement) {
  const r = src
  const dst = document.createElement('canvas')
  for (const size of [960, 720, 480]) {
    const k = Math.min(1, size / Math.max(r.width, r.height))
    dst.width = Math.max(1, Math.round(r.width * k))
    dst.height = Math.max(1, Math.round(r.height * k))
    const ctx = dst.getContext('2d')
    if (!ctx) throw Error('无法处理缩略图')
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, dst.width, dst.height)
    ctx.drawImage(src, 0, 0, dst.width, dst.height)
    const jpeg = dst.toDataURL('image/jpeg', 0.8).split(',')[1]
    if (jpeg && jpeg.length <= 145000) return jpeg
  }
  throw Error('缩略图过大，请先裁剪。')
}
