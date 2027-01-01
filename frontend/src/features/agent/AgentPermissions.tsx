import { useState } from 'react'
import { Button } from '../../components/ui/button.tsx'
import type { Actions } from './AgentPanel.tsx'
import { timeText, type Tools } from './client.ts'

const grants = [
  ['dot', '启用 Dot', '开启个人助理。记忆、提醒和设备控制分别授权，暂停 Dot 会保留记录。', 'enabled'],
  [
    'inventory',
    '读取物品与状态',
    '查看获准设备和家具的房间与户型坐标、近期状态及本人近半小时开关指令计数。',
    'enabled',
  ],
  ['memory', '私人记忆', '在本组服务器保存个人记录和物品备注。启用 Dot 后，你的智能助手和 Dot 都可查询。其他家庭成员不可见。', 'inventory'],
  ['learn', '从我的操作学习', '授权后，仅分析近 30 天本人成功的手动操作。至少 3 天相似才建议。', 'inventory'],
  [
    'reminders',
    '每日提醒',
    '按住宅时区在前台页面显示。物品提醒保留 1 小时，Dot 每日提醒保留到午夜，单次提醒保留到完成。',
    'memory',
  ],
  ['lights', '模拟灯光建议', '仅限我指定的模拟灯。每次需要先预览、再确认，不会自动执行。', 'reminders'],
  [
    'schedule',
    'Dot 定时任务',
    '管理员确认发布后按住宅时间自动操作模拟设备或另行授权的米家台灯。关闭此项会暂停已发布任务，重新启用后需逐项确认恢复。',
    'dot',
  ],
  [
    'control',
    'Dot 设备控制',
    '支持模拟灯光、空调、风扇、加湿器、净化器、电视、窗帘和电动窗。每次只操作一台，先核对参数再确认。家庭权限和占用保护仍生效。',
    'dot',
  ],
  ['physical', 'Dot 米家真机控制', '仅限本家庭已绑定的米家台灯开关。需另行确认，定时提醒不会自动开灯。', 'control'],
  ['trace', '识图建户', '仅管理员。默认本机识图。仅在外发预览中单独勾选后，才会发送缩略图。', 'enabled'],
  [
    'import',
    '导入房间与物品',
    '仅管理员。选择 JSON 后直接导入并校正物品位置。全程 AI 会单独取得当前会话的画布权限。不替换已有户型，不导入凭据。',
    'trace',
  ],
] as const

export function toggleGrant(tools: Tools, key: keyof Tools, value: boolean): Tools {
  const next = { ...tools, [key]: value }
  if (key !== 'enabled') {
    if (!next.inventory) {
      next.control = false
      next.schedule = false
    }
    for (const [child, , , parent] of grants) {
      if (parent !== 'enabled' && !next[parent]) next[child] = false
    }
  }
  return next
}

export default function AgentPermissions({ data, busy, client, change, admin }: Actions & { admin: boolean }) {
  const [next, set] = useState(data.tools)
  const [confirm, ask] = useState<'forget' | 'revoke'>()
  const revoked = grants
    .filter(([k]) => ['memory', 'learn', 'lights', 'reminders'].includes(k) && data.tools[k] && !next[k])
    .map(([, title]) => title)
  const dirty = (Object.keys(next) as (keyof Tools)[]).some((k) => next[k] !== data.tools[k])
  const submit = () =>
    change(() => client.tools(data.revision, next), next.enabled ? '授权已更新。' : '本地导入和个人工具已暂停。')
  return (
    <div className="space-y-4">
      <div className="rounded-lg bg-bg-app p-3">
        <label className="flex items-center gap-2 font-semibold">
          <input
            type="checkbox"
            className="size-4 accent-accent"
            checked={next.enabled}
            disabled={busy}
            onChange={(e) => {
              set(toggleGrant(next, 'enabled', e.target.checked))
              ask(undefined)
            }}
          />
          启用本地导入和个人工具
        </label>
        <p className="mt-1.5 text-xs leading-relaxed text-text-secondary">
          以下设置管理本地导入和 Dot。管理员可在对话中一次授权全程 AI
          编辑画布和提议设备控制，不会改变此处设置。暂停或切回稳定版会保留备注和计划，重新启用后学习从头开始。退出家庭、角色变化或转为受限账号会清除个人记忆。
          {data.learningSince && ' 当前授权起点为 ' + timeText(data.learningSince, data.zone) + '。'}
        </p>
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        {grants
          .filter(([k]) => !['trace', 'import', 'schedule'].includes(k) || admin)
          .map(([key, label, detail, dep]) => (
            <label
              key={key}
              className="flex gap-2 rounded-lg border border-border-default p-3 has-[:disabled]:opacity-60"
            >
              <input
                type="checkbox"
                className="mt-0.5 size-4 shrink-0 accent-accent"
                checked={!!next[key]}
                disabled={
                  busy ||
                  (!next.enabled && !next[key]) ||
                  (dep !== 'enabled' && !next[dep]) ||
                  ((key === 'control' || key === 'schedule') && !next.inventory)
                }
                onChange={(e) => {
                  set(toggleGrant(next, key, e.target.checked))
                  ask(undefined)
                }}
              />
              <span className="font-medium">
                {label}
                <span className="mt-1 block text-xs font-normal leading-relaxed text-text-secondary">
                  {detail}
                  {key === 'control' && !next.inventory && ' 需先授权读取物品与状态。'}
                </span>
              </span>
            </label>
          ))}
      </div>
      {confirm ? (
        <div className="space-y-2 rounded-md border border-status-danger p-3">
          <p role="alert">
            {confirm === 'forget'
              ? '停用全部工具并永久清除我的定时任务、备注、提醒和偏好？'
              : '撤回「' + revoked.join('、') + '」将清除相应的记忆、提醒或学习设置。是否继续？'}{' '}
            家庭操作日志仍保留。
          </p>
          <Button
            size="sm"
            variant="destructive"
            disabled={busy}
            onClick={() =>
              confirm === 'forget' ? change(() => client.forget(data.revision), '已清除全部个人记忆。') : submit()
            }
          >
            {confirm === 'forget' ? '确认清除全部' : '确认撤回'}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => ask(undefined)}>
            取消
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap justify-between gap-2">
          <Button
            variant="ghost"
            className="text-status-danger"
            disabled={busy || !data.revision}
            onClick={() => ask('forget')}
          >
            停用并清除全部
          </Button>
          <Button
            variant="default"
            disabled={busy || !dirty}
            onClick={() => (revoked.length ? ask('revoke') : submit())}
          >
            保存授权
          </Button>
        </div>
      )}
    </div>
  )
}
