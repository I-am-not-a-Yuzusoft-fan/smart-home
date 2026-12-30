import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog.tsx'

type Props = {
  open: boolean
  onOpenChange: (open: boolean) => void
}

const SHORTCUTS: { keys: string[]; desc: string }[] = [
  { keys: ['['], desc: '折叠 / 展开左侧栏' },
  { keys: [']'], desc: '折叠 / 展开右侧面板' },
  { keys: ['?'], desc: '打开快捷键速查' },
  { keys: ['Enter'], desc: '素材按钮按坐标放置，物品列表进入详情' },
  { keys: ['Tab', '↑ / ↓'], desc: '在位置与基础属性中选择并调整坐标、角度' },
  { keys: ['Esc'], desc: '取消当前选中 / 退出画弧 / 关闭抽屉' },
  { keys: ['Space', '拖拽'], desc: '平移户型画布（或中键拖拽）' },
  { keys: ['滚轮'], desc: '以鼠标为中心缩放画布' },
  { keys: ['Ctrl/Cmd', 'Z'], desc: '撤销户型修改（编辑模式）' },
  { keys: ['Ctrl/Cmd', 'Shift', 'Z'], desc: '重做户型修改（编辑模式）' },
  { keys: ['Shift'], desc: '画墙时解除正交吸附，自由角度' },
  { keys: ['拖拽'], desc: '画墙，按住 Ctrl 或 Alt 拖出弧墙' },
  { keys: ['B'], desc: '矩形框选，向右全包、向左相交' },
  { keys: ['P', 'Enter'], desc: '多边形圈选，点起点或回车完成，F 同时放大' },
  { keys: ['Shift', '点击'], desc: '增减选中对象，框选时按住可追加' },
  { keys: ['Ctrl/Cmd', 'A'], desc: '全选墙与物品' },
  { keys: ['Z'], desc: '拖框放大局部' },
  { keys: ['F'], desc: '聚焦选区，无选区时回到全览' },
  { keys: ['R'], desc: '按工具栏角度旋转，Shift 反向' },
  { keys: ['M'], desc: '移动选区，单击确定新中心' },
  { keys: ['Ctrl/Cmd', 'C / V'], desc: '复制 / 粘贴并指定落点' },
  { keys: ['Ctrl/Cmd', 'D'], desc: '直接复制到指定落点' },
  { keys: ['Delete'], desc: '确认删除选中的墙或物品' },
]

export default function ShortcutHelpDialog({ open, onOpenChange }: Props) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85dvh] max-w-md overflow-y-auto">
        <DialogHeader>
          <DialogTitle>快捷键速查</DialogTitle>
          <DialogDescription>在画布与工作区中使用快捷键提升操控效率</DialogDescription>
        </DialogHeader>
        <ul className="divide-y divide-border-default">
          {SHORTCUTS.map((item) => (
            <li key={item.desc} className="flex items-center justify-between gap-4 py-2 text-xs">
              <span className="text-text-secondary">{item.desc}</span>
              <span className="flex shrink-0 items-center gap-1">
                {item.keys.map((k) => (
                  <kbd
                    key={k}
                    className="rounded border border-border-default bg-bg-subtle px-1.5 py-0.5 font-mono text-[11px] text-text-primary"
                  >
                    {k}
                  </kbd>
                ))}
              </span>
            </li>
          ))}
        </ul>
      </DialogContent>
    </Dialog>
  )
}
