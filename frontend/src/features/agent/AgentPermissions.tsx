import { useState } from 'react'
import { Button } from '../../components/ui/button.tsx'
import type { Actions } from './AgentPanel.tsx'
import { timeText, type Tools } from './client.ts'

const grants = [
  ['inventory', '读取物品与状态', '查看获准设备和家具的房间与户型坐标、近期状态及本人近半小时开关指令计数。', 'enabled'],
  ['memory', '私人记忆', '在本组服务器为每件物品保存我的备注。其他家庭成员不可见。', 'inventory'],
  ['learn', '从我的操作学习', '授权后，仅分析近 30 天本人成功的手动操作。至少 3 天相似才建议。', 'inventory'],
  ['reminders', '每日提醒', '按住宅时区提醒。在前台页面内显示，到期后最多保留 1 小时。', 'memory'],
  ['lights', '模拟灯光建议', '仅限我指定的模拟灯。每次需要先预览、再确认，不会自动执行。', 'reminders'],
  ['trace', '识图建户', '限管理员。图像留在本机，经同意后将墙、门、窗坐标发给服务器校验。', 'enabled'],
] as const

export function toggleGrant(tools: Tools, key: keyof Tools, value: boolean): Tools {
  const next = { ...tools, [key]: value }
  if (key !== 'enabled') {
    for (const [child, , , parent] of grants) {
      if (parent !== 'enabled' && !next[parent]) next[child] = false
    }
  }
  return next
}

export default function AgentPermissions({ data, busy, client, change, admin }: Actions & { admin: boolean }) {
  const [next, set] = useState(data.tools)
  const [confirm, ask] = useState<'forget' | 'revoke'>()
  const revoked = grants.filter(([k]) => data.tools[k] && !next[k]).map(([, title]) => title)
  const dirty = (Object.keys(next) as (keyof Tools)[]).some(k => next[k] !== data.tools[k])
  const submit = () => change(() => client.tools(data.revision, next), next.enabled ? '授权已更新。' : 'Agent 已暂停。')
  return <div className="space-y-4">
    <div className="rounded-lg bg-bg-app p-3">
      <label className="flex items-center gap-2 font-semibold">
        <input type="checkbox" className="size-4 accent-accent" checked={next.enabled} disabled={busy}
          onChange={e => { set(toggleGrant(next, 'enabled', e.target.checked)); ask(undefined) }} />
        启用 Agent 模式
      </label>
      <p className="mt-1.5 text-xs leading-relaxed text-text-secondary">
        仅对本家庭中的本人账号生效。工具按规则运行，不调用外部模型。暂停或切回稳定版会保留备注和计划，重新启用后学习从头开始。退出家庭、角色变化或转为受限账号会清除个人记忆。
        {data.learningSince && ' 当前授权起点为 ' + timeText(data.learningSince, data.zone) + '。'}
      </p>
    </div>
    <div className="grid gap-2 sm:grid-cols-2">
      {grants.filter(([k]) => k !== 'trace' || admin).map(([key, label, detail, dep]) =>
        <label key={key} className="flex gap-2 rounded-lg border border-border-default p-3 has-[:disabled]:opacity-60">
          <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-accent"
            checked={next[key]} disabled={busy || (!next.enabled && !next[key]) || (dep !== 'enabled' && !next[dep])}
            onChange={e => { set(toggleGrant(next, key, e.target.checked)); ask(undefined) }} />
          <span className="font-medium">{label}
            <span className="mt-1 block text-xs font-normal leading-relaxed text-text-muted">{detail}</span>
          </span>
        </label>)}
    </div>
    {confirm ? <div className="space-y-2 rounded-md border border-status-danger p-3">
      <p role="alert">{confirm === 'forget' ? '停用全部工具并永久清除我的备注、提醒和偏好？' :
        '撤回「' + revoked.join('、') + '」将清除相应的记忆、提醒或学习设置。是否继续？'} 家庭操作日志仍保留。</p>
      <Button size="sm" variant="destructive" disabled={busy} onClick={() => confirm === 'forget'
        ? change(() => client.forget(data.revision), '已清除全部个人记忆。') : submit()}>
        {confirm === 'forget' ? '确认清除全部' : '确认撤回'}
      </Button>
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => ask(undefined)}>取消</Button>
    </div> : <div className="flex flex-wrap justify-between gap-2">
      <Button variant="ghost" className="text-status-danger" disabled={busy || !data.revision}
        onClick={() => ask('forget')}>停用并清除全部</Button>
      <Button variant="default" disabled={busy || !dirty}
        onClick={() => revoked.length ? ask('revoke') : submit()}>保存授权</Button>
    </div>}
  </div>
}
