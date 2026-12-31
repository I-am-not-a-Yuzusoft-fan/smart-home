import { useEffect, useState } from 'react'
import { BookOpen, ChevronRight } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from '../../components/ui/dialog'
import { type AgentClient, errorText, type SkillEntry } from './client'

type Props = {
  mode: 'agent' | 'dot'
  client: AgentClient
  disabled: boolean
  direct: boolean
  onChoose: (prompt: string) => void
  check: () => void
}

export default function SkillPicker({ client, disabled, mode, direct, onChoose, check }: Props) {
  const [shown, show] = useState(false)
  const [skills, setSkills] = useState<SkillEntry[]>()
  const [error, setError] = useState('')
  useEffect(() => {
    if (!shown || disabled) return
    const stop = new AbortController()
    setError('')
    setSkills(undefined)
    void client.skills(stop.signal).then(
      (data) => { if (!stop.signal.aborted) setSkills(data[mode]) },
      (e) => { if (!stop.signal.aborted) setError(errorText(e)) },
    )
    return () => stop.abort()
  }, [shown, client, disabled, mode])
  return (
    <Dialog open={shown && !disabled} onOpenChange={show}>
      <DialogTrigger asChild>
        <button type="button" aria-label="内置技能" title="内置技能"
          disabled={disabled}
          className="flex shrink-0 items-center gap-1 rounded-md border border-border-default bg-bg-app px-2 py-1 text-xs font-medium text-accent hover:bg-bg-subtle disabled:opacity-50">
          <BookOpen size={13} />技能
        </button>
      </DialogTrigger>
      <DialogContent className="max-h-[88dvh] w-[calc(100%-2rem)] max-w-md overflow-y-auto overscroll-contain p-4">
        <DialogTitle className="pr-8">{mode === 'dot' ? 'Dot' : '智能助手'} · 内置技能</DialogTitle>
        <DialogDescription className="mt-1.5 text-xs leading-5">
          点选示例后可修改再发送。离家检查只在本服务读取状态，不会发给模型。可用范围随工具权限变化。
        </DialogDescription>
        <div className="mt-3 space-y-2">
          {error ? <p role="alert" className="text-sm text-status-danger">{error}</p> :
            !skills ? <p role="status">正在读取可用技能…</p> :
            !skills.length ? <p className="text-sm">请先在工具权限中开启所需功能。</p> :
            skills.map((skill) => {
              const local = skill.tools.includes('check_home')
              const needsAI = !direct && (skill.name === 'layout' || skill.name === 'observations' && mode === 'agent')
              return (
                <button type="button" key={skill.name} aria-label={skill.title}
                  className="group block w-full rounded-xl border border-border-default bg-bg-app p-3 text-left hover:border-accent hover:bg-accent-soft focus-visible:outline-2 focus-visible:outline-accent"
                  onClick={() => {
                    show(false)
                    if (local) return check()
                    onChoose((direct ? '$' + skill.name + ' ' : '') + skill.example)
                  }}>
                  <span className="flex items-center gap-2 text-sm font-medium">
                    {skill.title}
                    <span className="ml-auto text-xs text-accent">{local ? '立即检查 · 只读' : needsAI ? '需全程 AI' : '填入示例'}</span>
                    <ChevronRight size={14} className="text-text-muted"/>
                  </span>
                  <span className="mt-1 block text-xs leading-5 text-text-secondary">{skill.description}</span>
                  {!local && <span className="mt-1.5 block break-words text-xs leading-5 text-text-primary">“{skill.example}”</span>}
                </button>
              )
            })}
        </div>
      </DialogContent>
    </Dialog>
  )
}
