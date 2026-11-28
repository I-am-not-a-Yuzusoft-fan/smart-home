import { ImagePlus, Palette, RotateCcw, Sparkles, Trash2 } from 'lucide-react'
import { useRef } from 'react'
import { toast } from 'sonner'
import {
  useThemeStore,
  type MascotRendererKind,
  type ThemeId,
} from '../../lib/themeStore.ts'
import { cn } from '../../lib/utils.ts'
import { Button } from '../ui/button.tsx'
import { Input } from '../ui/input.tsx'
import { Label } from '../ui/label.tsx'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover.tsx'
import { Slider } from '../ui/slider.tsx'
import { Switch } from '../ui/switch.tsx'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip.tsx'

const THEMES: { id: ThemeId; name: string; desc: string; swatch: string }[] = [
  { id: 'studio', name: '现代工程', desc: '默认答辩风格', swatch: '#2563eb' },
  { id: 'sakura-glass', name: '樱花毛玻璃', desc: '日系通透浅色', swatch: '#e11d74' },
  { id: 'ark-hud', name: '战术 HUD', desc: '二次元暗色霓虹', swatch: '#38bdf8' },
]

const ACCENT_PRESETS = ['#2563eb', '#e11d74', '#38bdf8', '#8b5cf6', '#10b981', '#f59e0b']

/**
 * 顶栏右侧「外观与看板娘」自定义工坊 Popover（Phase B-1）。
 */
export default function ThemeCustomizerPopover() {
  const theme = useThemeStore((s) => s.theme)
  const overrides = useThemeStore((s) => s.overrides)
  const wallpaperUrl = useThemeStore((s) => s.wallpaperUrl)
  const mascotVisible = useThemeStore((s) => s.mascotVisible)
  const mascotRenderer = useThemeStore((s) => s.mascotRenderer)
  const live2dModelUrl = useThemeStore((s) => s.live2dModelUrl)
  const setTheme = useThemeStore((s) => s.setTheme)
  const setOverrides = useThemeStore((s) => s.setOverrides)
  const setMascotVisible = useThemeStore((s) => s.setMascotVisible)
  const setMascotRenderer = useThemeStore((s) => s.setMascotRenderer)
  const setLive2dModelUrl = useThemeStore((s) => s.setLive2dModelUrl)
  const uploadWallpaper = useThemeStore((s) => s.uploadWallpaper)
  const clearWallpaper = useThemeStore((s) => s.clearWallpaper)
  const resetAll = useThemeStore((s) => s.resetAll)

  const wallInputRef = useRef<HTMLInputElement>(null)

  return (
    <Popover>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button variant="ghost" size="icon" aria-label="外观与主题工坊">
              <Palette className="h-4 w-4" />
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent>外观皮肤与看板娘设置</TooltipContent>
      </Tooltip>

      <PopoverContent className="w-80 space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold text-text-primary">外观与主题工坊</h3>
            <p className="text-[11px] text-text-muted">DOM 与 2D 户型画布一帧同步换肤</p>
          </div>
          <Button
            variant="ghost"
            size="xs"
            onClick={() => {
              void resetAll()
              toast.success('已重置为默认「现代工程」主题')
            }}
          >
            <RotateCcw className="h-3 w-3" />
            重置
          </Button>
        </div>

        {/* 内置皮肤 */}
        <div className="grid grid-cols-3 gap-1.5">
          {THEMES.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => {
                setTheme(t.id)
                setOverrides({ accent: undefined })
              }}
              className={cn(
                'flex cursor-pointer flex-col items-start gap-1 rounded-[var(--radius-sm)] border p-2 text-left transition-colors',
                theme === t.id
                  ? 'border-accent bg-accent-soft'
                  : 'border-border-default bg-bg-subtle/40 hover:border-border-strong',
              )}
            >
              <span className="h-3 w-3 rounded-full" style={{ background: t.swatch }} />
              <span className="text-xs font-medium text-text-primary">{t.name}</span>
              <span className="text-[10px] text-text-muted">{t.desc}</span>
            </button>
          ))}
        </div>

        {/* 主色调微调 */}
        <div className="space-y-1.5">
          <Label>自定义主色</Label>
          <div className="flex items-center gap-1.5">
            {ACCENT_PRESETS.map((color) => (
              <button
                key={color}
                type="button"
                aria-label={`主色 ${color}`}
                onClick={() => setOverrides({ accent: color })}
                className={cn(
                  'h-6 w-6 cursor-pointer rounded-full border-2 transition-transform hover:scale-110',
                  overrides.accent === color ? 'border-text-primary scale-110' : 'border-transparent',
                )}
                style={{ background: color }}
              />
            ))}
            <input
              type="color"
              aria-label="自定义拾色器"
              value={overrides.accent ?? '#2563eb'}
              onChange={(e) => setOverrides({ accent: e.target.value })}
              className="ml-auto h-6 w-8 cursor-pointer rounded border border-border-default bg-transparent"
            />
          </div>
        </div>

        {/* 毛玻璃与圆角 */}
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1">
            <div className="flex justify-between text-[11px]">
              <span className="text-text-muted">毛玻璃模糊</span>
              <span className="font-mono text-text-primary">{overrides.glassBlur ?? 12}px</span>
            </div>
            <Slider
              min={0}
              max={24}
              step={2}
              value={[overrides.glassBlur ?? 12]}
              onValueChange={([v]) => setOverrides({ glassBlur: v })}
            />
          </div>
          <div className="space-y-1">
            <div className="flex justify-between text-[11px]">
              <span className="text-text-muted">卡片圆角</span>
              <span className="font-mono text-text-primary">{overrides.radiusMd ?? 10}px</span>
            </div>
            <Slider
              min={4}
              max={18}
              step={2}
              value={[overrides.radiusMd ?? 10]}
              onValueChange={([v]) => setOverrides({ radiusMd: v })}
            />
          </div>
        </div>

        {/* 本地壁纸（IndexedDB 持久化） */}
        <div className="space-y-1.5 border-t border-border-default pt-3">
          <div className="flex items-center justify-between">
            <Label>自定义背景壁纸（本地存储）</Label>
            {wallpaperUrl ? (
              <Button
                variant="ghost"
                size="xs"
                className="text-status-danger"
                onClick={() => {
                  void clearWallpaper()
                  toast.info('已清除自定义壁纸')
                }}
              >
                <Trash2 className="h-3 w-3" />
                清除
              </Button>
            ) : null}
          </div>
          <input
            ref={wallInputRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0]
              if (!file) return
              void uploadWallpaper(file)
                .then(() => toast.success('壁纸已保存至本地浏览器'))
                .catch((err) => toast.error(err instanceof Error ? err.message : '壁纸保存失败'))
              e.target.value = ''
            }}
          />
          <Button variant="outline" size="xs" className="w-full" onClick={() => wallInputRef.current?.click()}>
            <ImagePlus className="h-3.5 w-3.5" />
            {wallpaperUrl ? '更换本地壁纸图片' : '上传本地壁纸图片'}
          </Button>
          {wallpaperUrl ? (
            <div className="space-y-1 pt-1">
              <div className="flex justify-between text-[11px]">
                <span className="text-text-muted">壁纸不透明度</span>
                <span className="font-mono text-text-primary">
                  {Math.round((overrides.wallpaperOpacity ?? 0.25) * 100)}%
                </span>
              </div>
              <Slider
                min={10}
                max={70}
                step={5}
                value={[Math.round((overrides.wallpaperOpacity ?? 0.25) * 100)]}
                onValueChange={([v]) => setOverrides({ wallpaperOpacity: v / 100 })}
              />
            </div>
          ) : null}
        </div>

        {/* 看板娘设置 */}
        <div className="space-y-2 border-t border-border-default pt-3">
          <div className="flex items-center justify-between">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-text-primary">
              <Sparkles className="h-3.5 w-3.5 text-accent" />
              显示看板娘与智能管家
            </span>
            <Switch checked={mascotVisible} onCheckedChange={setMascotVisible} />
          </div>

          {mascotVisible ? (
            <div className="space-y-2">
              <div className="grid grid-cols-3 gap-1 rounded-[var(--radius-sm)] bg-bg-subtle p-0.5 text-[11px]">
                {(
                  [
                    ['sprite', '立绘'],
                    ['spine', 'Spine 3.6'],
                    ['live2d', 'Live2D'],
                  ] as const
                ).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setMascotRenderer(k as MascotRendererKind)}
                    className={cn(
                      'cursor-pointer rounded py-1 font-medium transition-colors',
                      mascotRenderer === k
                        ? 'bg-bg-surface text-accent shadow-xs'
                        : 'text-text-muted hover:text-text-primary',
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {mascotRenderer === 'live2d' ? (
                <Input
                  value={live2dModelUrl}
                  onChange={(e) => setLive2dModelUrl(e.target.value)}
                  placeholder="输入开源 .model3.json URL（留空回退立绘）"
                  className="h-7 text-[11px]"
                />
              ) : null}
            </div>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  )
}
