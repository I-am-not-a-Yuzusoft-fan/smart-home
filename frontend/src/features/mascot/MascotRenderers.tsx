import { useEffect, useRef, useState } from 'react'
import { motion } from 'motion/react'
import type { MascotRendererKind } from '../../lib/themeStore.ts'
import type { MascotMood } from './director.ts'
import type { LoadedSakuraPack } from './sakuraImport.ts'

import type { CubismPack } from './cubismPack.ts'

type RendererProps = {
  cubism?: CubismPack
  mood: MascotMood
  speaking: boolean
  nodTick: number
  pack: LoadedSakuraPack | null
  rendererKind: MascotRendererKind
}

/**
 * 仓库内置原创轻量 SVG 看板娘（零第三方版权风险）。
 * 根据 6 种标准情绪实时变化眉眼、嘴型、腮红与光晕配色。
 */
function OriginalSvgMascot({ mood, speaking }: { mood: MascotMood; speaking: boolean }) {
  const isShy = mood === '害羞'
  const isSurprised = mood === '惊讶'
  const isDispleased = mood === '不满'
  const isConfused = mood === '困惑'
  const isRequest = mood === '请求'

  return (
    <svg viewBox="0 0 120 132" className="h-full w-full select-none drop-shadow-md" aria-hidden="true">
      <defs>
        <linearGradient id="mascotHair" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="var(--accent, #ec4899)" stopOpacity="0.92" />
          <stop offset="100%" stopColor="#6366f1" stopOpacity="0.95" />
        </linearGradient>
        <linearGradient id="mascotCoat" x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stopColor="#ffffff" stopOpacity="0.96" />
          <stop offset="100%" stopColor="#e2e8f0" stopOpacity="0.96" />
        </linearGradient>
      </defs>

      {/* 背景光环 */}
      <circle cx="60" cy="64" r="48" fill="var(--accent, #4f6bed)" fillOpacity="0.12" />

      {/* 后发 */}
      <path d="M22 62 C20 26, 40 12, 60 12 C80 12, 100 26, 98 62 L102 104 Q60 116 18 104 Z" fill="url(#mascotHair)" />

      {/* 服装肩颈 */}
      <path d="M30 124 C32 98, 44 92, 60 92 C76 92, 88 98, 90 124 Z" fill="url(#mascotCoat)" stroke="var(--accent, #4f6bed)" strokeWidth="1.5" />
      <path d="M51 94 L60 108 L69 94" fill="none" stroke="var(--accent, #4f6bed)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="60" cy="112" r="3" fill="var(--accent, #4f6bed)" />

      {/* 脸庞 */}
      <ellipse cx="60" cy="60" rx="28" ry="27" fill="#fff4eb" />

      {/* 刘海 */}
      <path d="M29 52 C32 28, 48 20, 60 20 C72 20, 88 28, 91 52 C84 42, 76 46, 70 38 C64 48, 56 48, 50 38 C44 46, 36 42, 29 52 Z" fill="url(#mascotHair)" />

      {/* 发饰（智能家居菱形徽章） */}
      <polygon points="84,32 90,38 84,44 78,38" fill="#fbbf24" stroke="#fff" strokeWidth="1.2" />

      {/* 腮红 */}
      <ellipse cx="42" cy="67" rx="5.5" ry="2.8" fill="#fb7185" fillOpacity={isShy ? 0.65 : 0.25} />
      <ellipse cx="78" cy="67" rx="5.5" ry="2.8" fill="#fb7185" fillOpacity={isShy ? 0.65 : 0.25} />

      {/* 眉毛 */}
      {isDispleased ? (
        <>
          <path d="M40 49 L52 53" stroke="#334155" strokeWidth="2.2" strokeLinecap="round" />
          <path d="M80 49 L68 53" stroke="#334155" strokeWidth="2.2" strokeLinecap="round" />
        </>
      ) : isConfused ? (
        <>
          <path d="M40 52 Q46 47 52 51" stroke="#334155" strokeWidth="2" fill="none" strokeLinecap="round" />
          <path d="M68 49 Q74 46 80 50" stroke="#334155" strokeWidth="2" fill="none" strokeLinecap="round" />
        </>
      ) : (
        <>
          <path d="M41 50 Q46 47 51 50" stroke="#475569" strokeWidth="1.8" fill="none" strokeLinecap="round" />
          <path d="M69 50 Q74 47 79 50" stroke="#475569" strokeWidth="1.8" fill="none" strokeLinecap="round" />
        </>
      )}

      {/* 眼睛 */}
      {isShy ? (
        <>
          <path d="M41 60 Q46 55 51 60" stroke="#1e293b" strokeWidth="2.4" fill="none" strokeLinecap="round" />
          <path d="M69 60 Q74 55 79 60" stroke="#1e293b" strokeWidth="2.4" fill="none" strokeLinecap="round" />
        </>
      ) : (
        <>
          <ellipse cx="46" cy="59" rx={isSurprised ? 4.8 : 4.2} ry={isSurprised ? 5.6 : 4.8} fill="#1e293b" />
          <ellipse cx="74" cy="59" rx={isSurprised ? 4.8 : 4.2} ry={isSurprised ? 5.6 : 4.8} fill="#1e293b" />
          <circle cx="44.5" cy="57.2" r="1.5" fill="#ffffff" />
          <circle cx="72.5" cy="57.2" r="1.5" fill="#ffffff" />
          {isRequest ? (
            <>
              <circle cx="47.5" cy="61" r="1" fill="#f472b6" />
              <circle cx="75.5" cy="61" r="1" fill="#f472b6" />
            </>
          ) : null}
        </>
      )}

      {/* 嘴型 */}
      {speaking ? (
        <ellipse cx="60" cy="74" rx="4.2" ry="3.2" fill="#f43f5e" />
      ) : isSurprised ? (
        <circle cx="60" cy="74" r="3.4" fill="#f43f5e" />
      ) : isDispleased ? (
        <path d="M54 76 Q60 72 66 76" stroke="#334155" strokeWidth="2.2" fill="none" strokeLinecap="round" />
      ) : isConfused ? (
        <path d="M55 75 Q60 73 65 75" stroke="#334155" strokeWidth="2" fill="none" strokeLinecap="round" />
      ) : (
        <path d="M54 73 Q60 79 66 73" stroke="#e11d48" strokeWidth="2.2" fill="none" strokeLinecap="round" />
      )}

      {/* 情绪气泡角标 */}
      {isConfused ? (
        <text x="93" y="34" fontSize="16" fontWeight="700" fill="var(--accent, #4f6bed)">?</text>
      ) : isSurprised ? (
        <text x="95" y="34" fontSize="16" fontWeight="700" fill="#ef4444">!</text>
      ) : null}
    </svg>
  )
}

function SpriteRenderer({ mood, speaking, nodTick, pack }: Pick<RendererProps, 'mood' | 'speaking' | 'nodTick' | 'pack'>) {
  const portraitUrl = pack?.portraits[mood] ?? pack?.portraits['中性']

  return (
    <motion.div
      key={nodTick}
      initial={{ y: 0, scale: 1 }}
      animate={{
        y: [0, -5, 0],
        scale: speaking ? [1, 1.03, 1] : 1,
      }}
      transition={{ duration: 0.42, ease: 'easeOut' }}
      className="relative h-full w-full overflow-hidden rounded-2xl"
    >
      {portraitUrl ? (
        <img
          src={portraitUrl}
          alt={pack?.name ?? '看板娘'}
          className="h-full w-full object-contain object-bottom drop-shadow-md select-none pointer-events-none"
          draggable={false}
        />
      ) : (
        <OriginalSvgMascot mood={mood} speaking={speaking} />
      )}
    </motion.div>
  )
}

/**
 * 可选 Spine 3.6 WebGL 扩展槽：
 * 仅在开发者手动放置 .gitignore 忽略的 /mascots/local/spine/spine-webgl.js 时启用，
 * 否则静默降级为 SpriteRenderer，确保公共仓库零第三方专有运行库。
 */
function SpineRenderer(props: RendererProps) {
  const [available, setAvailable] = useState<'checking' | 'ready' | 'fallback'>('checking')

  useEffect(() => {
    let cancelled = false
    fetch('/mascots/local/spine/spine-webgl.js', { method: 'HEAD' })
      .then((res) => {
        if (!cancelled) setAvailable(res.ok ? 'ready' : 'fallback')
      })
      .catch(() => {
        if (!cancelled) setAvailable('fallback')
      })
    return () => {
      cancelled = true
    }
  }, [])

  return (
    <div className="relative h-full w-full">
      <SpriteRenderer mood={props.mood} speaking={props.speaking} nodTick={props.nodTick} pack={props.pack} />
      {available === 'fallback' ? (
        <span className="pointer-events-none absolute bottom-1 left-1/2 -translate-x-1/2 whitespace-nowrap rounded bg-black/65 px-1.5 py-0.5 text-[9px] text-white">
          Spine 未放置 · 立绘兜底
        </span>
      ) : null}
    </div>
  )
}

function Live2DRenderer(props: RendererProps) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const pose = useRef(props)
  const [ready, setReady] = useState(false)
  useEffect(() => { pose.current = props }, [props])
  useEffect(() => {
    setReady(false)
    const controller = new AbortController()
    const { signal } = controller
    const fail = (error: unknown) => {
      if (signal.aborted) return
      controller.abort()
      setReady(false)
      console.warn('Live2D 加载失败，已切换为立绘', error)
    }
    void import('./yoruno.ts').then(async ({ mountYoruno }) => {
      if (signal.aborted) return
      await mountYoruno(canvas.current!, () => pose.current, signal, fail, props.cubism)
      if (!signal.aborted) setReady(true)
    }).catch(fail)
    return () => controller.abort()
  }, [props.cubism])
  return (
    <div className="relative h-full w-full">
      {!ready && <SpriteRenderer {...props} />}
      <canvas
        ref={canvas}
        aria-hidden="true"
        className={`pointer-events-none absolute inset-0 h-full w-full ${ready ? '' : 'hidden'}`}
      />
    </div>
  )
}

export function MascotRenderer(props: RendererProps) {
  switch (props.rendererKind) {
    case 'spine':
      return <SpineRenderer {...props} />
    case 'live2d':
      return <Live2DRenderer key={props.cubism?.id ?? 'builtin'} {...props} />
    case 'sprite':
    default:
      return <SpriteRenderer mood={props.mood} speaking={props.speaking} nodTick={props.nodTick} pack={props.pack} />
  }
}
