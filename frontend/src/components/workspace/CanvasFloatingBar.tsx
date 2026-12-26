import {
  Box,
  Download,
  Grid3X3,
  Image,
  Layers,
  Map as MapIcon,
  Maximize2,
  Minus,
  Plus,
  Redo2,
  Ruler,
  Spline,
  Undo2,
  RotateCcw,
} from 'lucide-react'
import { motion } from 'motion/react'
import { Button } from '../ui/button.tsx'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip.tsx'
import type { WorkspaceMode } from './AppHeader.tsx'

export type CanvasViewMode = '2d' | '3d'

type Props = {
  mode: WorkspaceMode
  viewMode: CanvasViewMode
  showTextures: boolean
  scale: number
  gridSnap: boolean
  gridCm: number
  showDims: boolean
  arcMode: boolean
  showUnderlay: boolean
  undoCount: number
  canReset: boolean
  onReset: () => void
  canRedo: boolean
  saving: boolean
  onViewModeChange: (next: CanvasViewMode) => void
  onToggleTextures: () => void
  onZoomIn: () => void
  onZoomOut: () => void
  onFit: () => void
  onToggleGrid: () => void
  onToggleDims: () => void
  onToggleArc: () => void
  onToggleUnderlay: () => void
  onUndo: () => void
  onRedo: () => void
  onExportPng: () => void
}

/**
 * 画布底部悬浮胶囊控制条：
 * 通用：2D/3D 切换 / 写实贴图 / 缩放 / 全览 / 网格 / 尺寸标注 / 导出 PNG
 * 编辑模式附加：画弧 / 底图定标 / 撤销 / 重做
 */
export default function CanvasFloatingBar({
  mode,
  viewMode,
  showTextures,
  scale,
  gridSnap,
  gridCm,
  showDims,
  arcMode,
  showUnderlay,
  undoCount,
  canReset,
  onReset,
  canRedo,
  saving,
  onViewModeChange,
  onToggleTextures,
  onZoomIn,
  onZoomOut,
  onFit,
  onToggleGrid,
  onToggleDims,
  onToggleArc,
  onToggleUnderlay,
  onUndo,
  onRedo,
  onExportPng,
}: Props) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.18, ease: 'easeOut' }}
      className="surface-glass pointer-events-auto absolute bottom-4 left-1/2 z-20 flex -translate-x-1/2 items-center gap-1 rounded-full max-sm:w-[calc(100%-16px)] max-sm:flex-wrap max-sm:justify-center max-sm:rounded-2xl border px-2 py-1.5 shadow-[var(--shadow-md)]"
      onMouseDown={(e) => e.stopPropagation()}
    >
      {/* 2D / 3D 同源视图切换 */}
      <div className="flex items-center rounded-full bg-bg-subtle p-0.5">
        <button
          type="button"
          onClick={() => onViewModeChange('2d')}
          className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors ${
            viewMode === '2d' ? 'bg-accent text-white shadow-xs' : 'text-text-secondary hover:text-text-primary'
          }`}
        >
          <MapIcon className="h-3 w-3" />
          <span>2D</span>
        </button>
        <button
          type="button"
          onClick={() => onViewModeChange('3d')}
          className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors ${
            viewMode === '3d' ? 'bg-accent text-white shadow-xs' : 'text-text-secondary hover:text-text-primary'
          }`}
        >
          <Box className="h-3 w-3" />
          <span>3D</span>
        </button>
      </div>

      {viewMode === '2d' ? (
        <>
          <div className="mx-0.5 hidden h-4 w-px bg-border-default sm:block" />
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant={showTextures ? 'soft' : 'ghost'}
                size="xs"
                aria-label={showTextures ? '写实贴图' : '简洁蓝图'}
                aria-pressed={showTextures}
                onClick={onToggleTextures}
                className="rounded-full"
              >
                <Layers className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">{showTextures ? '写实贴图' : '简洁蓝图'}</span>
              </Button>
            </TooltipTrigger>
            <TooltipContent>切换 2D 地板写实贴图与简洁蓝图模式</TooltipContent>
          </Tooltip>
          <div className="mx-0.5 hidden h-4 w-px bg-border-default sm:block" />
        </>
      ) : null}

      {viewMode === '2d' && mode === 'edit' ? (
        <>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant={arcMode ? 'soft' : 'ghost'}
                size="xs"
                disabled={saving}
                aria-label="画弧"
                aria-pressed={arcMode}
                onClick={onToggleArc}
                className="rounded-full"
              >
                <Spline className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">画弧</span>
              </Button>
            </TooltipTrigger>
            <TooltipContent>画弧墙：拖出弦后移动鼠标定弧度，单击落定</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant={showUnderlay ? 'soft' : 'ghost'}
                size="xs"
                aria-label="底图"
                onClick={onToggleUnderlay}
                className="rounded-full"
              >
                <Image className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">底图</span>
              </Button>
            </TooltipTrigger>
            <TooltipContent>上传户型参考底图与两点定标</TooltipContent>
          </Tooltip>

          <div className="mx-0.5 hidden h-4 w-px bg-border-default sm:block" />

          <div className="surface-glass absolute bottom-full left-1/2 mb-2 flex -translate-x-1/2 items-center gap-1 whitespace-nowrap rounded-full border px-1.5 py-1 shadow-sm" role="group" aria-label="户型历史">
            <Button variant="ghost" size="xs" disabled={!undoCount || saving} onClick={onUndo}
              aria-label="撤销" title="撤销上一步（Ctrl/Cmd+Z）">
              <Undo2 className="h-3.5 w-3.5" />撤销
              <span className="font-mono text-[10px] tabular-nums">{undoCount}/20</span>
            </Button>
            <Button variant="ghost" size="xs" disabled={!canRedo || saving} onClick={onRedo}
              aria-label="重做" title="重做（Ctrl/Cmd+Shift+Z）">
              <Redo2 className="h-3.5 w-3.5" />重做
            </Button>
            <div className="mx-0.5 hidden h-4 w-px bg-border-default sm:block" />
            <Button variant="ghost" size="xs" disabled={!canReset || saving} onClick={onReset}
              aria-label="重置" title="恢复到打开本网页时的户型">
              <RotateCcw className="h-3.5 w-3.5" />重置
            </Button>
          </div>
        </>
      ) : null}

      {viewMode === '2d' ? (
        <>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant={gridSnap ? 'soft' : 'ghost'}
                size="icon"
                className="h-7 w-7 rounded-full"
                onClick={onToggleGrid}
                aria-label="切换网格吸附"
              >
                <Grid3X3 className="h-3.5 w-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>网格吸附 {gridCm}cm（{gridSnap ? '已开' : '已关'}）</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant={showDims ? 'soft' : 'ghost'}
                size="icon"
                className="h-7 w-7 rounded-full"
                onClick={onToggleDims}
                aria-label="切换尺寸标注"
              >
                <Ruler className="h-3.5 w-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>建筑尺寸标注（{showDims ? '显示' : '隐藏'}）</TooltipContent>
          </Tooltip>

          <div className="mx-0.5 hidden h-4 w-px bg-border-default sm:block" />

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7 rounded-full"
                onClick={onZoomOut}
                aria-label="缩小画布"
              >
                <Minus className="h-3.5 w-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>缩小画布</TooltipContent>
          </Tooltip>

          <button
            type="button"
            onClick={onFit}
            className="min-w-[44px] cursor-pointer rounded-full px-1.5 py-0.5 text-center font-mono text-[11px] font-medium text-text-secondary hover:bg-bg-subtle hover:text-text-primary"
            title="点击回到全览"
          >
            {Math.round(scale * 100)}%
          </button>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7 rounded-full"
                onClick={onZoomIn}
                aria-label="放大画布"
              >
                <Plus className="h-3.5 w-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>放大画布</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7 rounded-full"
                onClick={onFit}
                aria-label="适配全览"
              >
                <Maximize2 className="h-3.5 w-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>回到全览</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7 rounded-full"
                onClick={onExportPng}
                aria-label="导出 PNG"
              >
                <Download className="h-3.5 w-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>导出平面图 PNG</TooltipContent>
          </Tooltip>
        </>
      ) : null}
    </motion.div>
  )
}
