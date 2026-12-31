import { useEffect, useMemo, useState } from 'react'
import { Button } from '../../components/ui/button.tsx'
import type { Actions } from './AgentPanel.tsx'
import { matchesInventory, observationGaps } from './inventory.ts'
import {
  errorText, field, itemName, itemPosition, minuteText, onText, timeText,
  type AgentItem, type AgentClient, type Insights, type Reading, type Memo,
} from './client.ts'

export default function AgentMemory(actions: Actions) {
  const { data } = actions
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState('all')
  const [selected, select] = useState('')
  const matches = useMemo(() => {
    return data.items.filter(i => (filter === 'all' || filter === i.kind ||
      filter === 'habit' && i.habit || filter === 'saved' && (i.memo.minute !== null || i.memo.note)) &&
      matchesInventory(i, search))
  }, [data, search, filter])
  const item = matches.find(i => i.id === selected) || matches[0]
  return <div className="grid min-w-0 grid-cols-1 gap-4">
    <div className="space-y-2">
      <div className="flex gap-2">
        <input type="search" value={search} maxLength={120} onChange={e => setSearch(e.target.value)}
          aria-label="搜索房间、物品或备注" placeholder="搜索房间、物品或备注" className={field + ' w-full'} />
        <select className={field + ' shrink-0'} aria-label="物品筛选" value={filter} onChange={e => setFilter(e.target.value)}>
          <option value="all">全部 {data.items.length}</option>
          <option value="device">智能设备</option>
          <option value="furniture">普通家具</option>
          <option value="saved">有记忆</option>
          {data.tools.learn && <option value="habit">建议 {data.items.filter(i => i.habit).length}</option>}
        </select>
      </div>
      <p className="text-xs text-text-muted">试问「沙发在哪里」或「阅读灯过去半小时开了几次」。搜索只读，不会下发指令。</p>
      <div className="max-h-[19dvh] space-y-1 overflow-y-auto">
        {!item && <p className="p-3 text-xs text-text-muted">{data.items.length ? '没有符合条件的物品。' : '本户暂无可见物品。'}</p>}
        {matches.map(i => <button type="button" key={i.id} onClick={() => select(i.id)}
          aria-pressed={i.id === item?.id} disabled={actions.busy}
          className="block w-full rounded-md p-2 text-left hover:bg-bg-subtle aria-pressed:bg-accent-soft aria-pressed:text-accent">
          <span className="block truncate font-medium">{itemName(i)}</span>
          <span className="text-xs text-text-secondary">
            {i.typeName}{i.kind === 'device' && ' · ' + onText(i.on)}
            {i.memo.minute !== null && ' · ' + minuteText(i.memo.minute)}
            {i.habit && ' · 有建议'}
          </span>
        </button>)}
      </div>
    </div>
    {item && <Editor {...actions} item={item} key={item.id + '-' + data.revision} />}
  </div>
}

function Editor({ data, client, change, busy, item }: Actions & { item: AgentItem }) {
  const [memo, setMemo] = useState(item.memo)
  const [clear, askClear] = useState(false)
  const { tools } = data
  const habit = item.habit
  const canSuggest = tools.lights && item.lamp
  function update(patch: Partial<Memo>) {
    setMemo(m => ({ ...m, ...patch }))
    askClear(false)
  }
  const save = (next: Memo, message: string) => change(() => client.save(data.revision, item.id, next), message)
  return <fieldset disabled={busy} className="min-w-0 space-y-3">
    <h3 className="break-words font-semibold">{itemName(item)}</h3>
    <p className="text-xs text-text-secondary">{itemPosition(item)}。仅代表图上位置。</p>
    {item.kind === 'device' && <DeviceState client={client} item={item} zone={data.zone} now={data.now} />}
    {habit && <div className="space-y-2 rounded-lg bg-accent-soft p-3 text-xs">
      <p>你有 {habit.days} 天在 {minuteText(habit.minute)} 起的半小时内手动{habit.text}。是否每天提醒？</p>
      <p>最近一次操作在 {timeText(habit.last, data.zone)}。</p>
      {tools.reminders ? <Button size="xs" onClick={() => update({
        minute: habit.minute, target: canSuggest ? habit.target : null,
        note: memo.note || habit.text + (item.name || item.typeName),
      })}>填入建议，待保存</Button> : <p>启用每日提醒后可采纳该建议。</p>}
    </div>}
    {tools.memory && <label className="block space-y-1">
      <span>私人备注</span>
      <input className={field + ' w-full'} aria-label="私人备注" value={memo.note} maxLength={200}
        placeholder="例如，每天检查儿童书桌的照明" onChange={e => update({ note: e.target.value })} />
    </label>}
    {tools.reminders && <div className="flex flex-wrap items-end gap-2">
      <label className="space-y-1">每日提醒
        <input type="time" aria-label="每日提醒时间" className={field + ' block'} value={minuteText(memo.minute)}
          onChange={e => {
            const [h, m] = e.target.value.split(':').map(Number)
            update(e.target.value ? { minute: h * 60 + m } : { minute: null, target: null })
          }} />
      </label>
      {memo.minute !== null && <>
        {canSuggest && <select aria-label="模拟灯光建议" className={field}
          value={memo.target == null ? '' : String(memo.target)}
          onChange={e => update({ target: e.target.value === '' ? null : e.target.value === 'true' })}>
          <option value="">仅提醒</option><option value="true">询问是否开灯</option><option value="false">询问是否关灯</option>
        </select>}
        <Button size="sm" variant="ghost" onClick={() => update({ minute: null, target: null })}>取消时间</Button>
      </>}
    </div>}
    {tools.learn && item.kind === 'device' && <label className="flex items-center gap-2 text-xs">
      <input type="checkbox" className="accent-accent" checked={memo.muted}
        onChange={e => update({ muted: e.target.checked })} />不再为这件物品分析习惯
    </label>}
    {(tools.memory || tools.learn && item.kind === 'device') && <div className="flex flex-wrap gap-2">
      <Button variant="default" disabled={busy || JSON.stringify(item.memo) === JSON.stringify(memo)}
        onClick={() => save(memo, '已保存，仅本人可见。')}>保存记忆</Button>
      {(item.memo.note || item.memo.minute !== null) && (clear ? <>
        <Button variant="destructive" onClick={() =>
          save({ ...item.memo, note: '', target: null, minute: null }, '已清除这件物品的备注与提醒。')}>确认删除备注和提醒</Button>
        <Button onClick={() => askClear(false)}>取消</Button>
      </> : <Button variant="ghost" onClick={() => askClear(true)}>清除此物品</Button>)}
    </div>}
    <p className="text-xs leading-relaxed text-text-muted">时间按住宅所在地计算。请先保存再切换物品或页面。请勿填写门锁密码等敏感信息。</p>
  </fieldset>
}

const labels: Record<string, [string, string]> = {
  on: ['电源', ''], speed: ['风速', ''], brightness: ['亮度', '%'], volume: ['音量', '%'], target_temp: ['目标温度', ' ℃'],
  position: ['开合度', '%'], color_temp: ['色温', ' K'], temperature: ['温度', ' ℃'], humidity: ['湿度', '%'],
  illuminance: ['照度', ' lx'], occupied: ['有人', ''], open: ['打开', ''], locked: ['上锁', ''],
  device_temperature: ['设备温度', ' ℃'], overheated: ['设备报告过热', ''], power_w: ['功率', ' W'],
}

export function readText(r: Reading, zone: string) {
  const [label, unit] = labels[r.key] ?? [r.key, '']
  const value = typeof r.value === 'number' ? r.value + unit : r.key === 'on' ? onText(r.value) : r.value ? '是' : '否'
  const source = r.source === 'manual' ? '手动' : r.source === 'automation' ? '自动化' : r.source === 'timeout' ? '超时' : r.source === 'simulator' ? '仿真' : r.source === 'record' ? '记录' : '设备回读'
  return [label + ' ' + value, source, timeText(r.at, zone)].join(' · ')
}

function DeviceState({ item, zone, client, now }: { item: AgentItem; zone: string; client: AgentClient; now: string }) {
  const [info, setInfo] = useState<Insights>()
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    setInfo(undefined)
    setError('')
    client.insights(item.id).then(next => { if (live) setInfo(next) })
      .catch(e => { if (live) setError(errorText(e)) })
    return () => { live = false }
  }, [client, item.id, now])
  const temperature = info?.readings.find(r => r.key === 'device_temperature' && typeof r.value === 'number')
  const hot = info?.readings.find(r => r.key === 'overheated' && r.value === true)
  return <div className="space-y-1 rounded-md bg-bg-app p-3 text-xs leading-relaxed">
    {item.status !== 'normal' && <p className="text-status-danger">设备状态异常，请先现场核对。</p>}
    {error || (!info ? '正在读取设备状态…' : <>
      <p className="font-medium">住宅时间 · {timeText(info.windowStart, zone)} 至 {timeText(info.windowEnd, zone)}（{zone}）</p>
      <p>近 30 分钟有效开关记录 {info.samples} 条{info.partial ? '，记录不完整' : ''}。仅记录变化，无法保证连续监测。</p>
      {observationGaps(info).map(text => <p key={text} className="font-medium">{text}。</p>)}
      {info.samples > 0 && <>
        <p>可观察到的状态变化 · 关转开 {info.starts} 次、开转关 {info.stops} 次。</p>
        <p>其中由设备上报的新状态为开 {info.reportedStarts} 次、关 {info.reportedStops} 次。</p>
      </>}
      <p>本人成功指令 · 开 {info.commandsOn} 次、关 {info.commandsOff} 次{info.commandsPartial ? '，仅统计最近 501 次' : ''}。成功指令可能不改变状态。</p>
      {info.starts >= 3 && <p className="font-medium text-status-danger">开关较频繁，请核对操作记录和设备实际温度。</p>}
      {hot && <p className="font-semibold text-status-danger">设备于 {timeText(hot.at, zone)} 报告过热，请停止重复操作并核对现场。</p>}
      <p>{temperature ? '上次上报 · ' + readText(temperature, zone) : info.readings.some(r => r.key === 'temperature')
        ? '环境温度无法代表设备内部温度。' : '无温度读数，无法判断设备是否过热。'}</p>
      <details>
        <summary className="cursor-pointer text-accent">状态与最近开关记录</summary>
        <p>以下为最后一次状态变化时间，未必代表当前实测值。</p>
        {info.readings.map(r => <p key={r.key}>{readText(r, zone)}</p>)}
        <div className="mt-1 border-t border-border-default pt-1">
          {!info.recent.length && '暂无近期记录。'}
          {info.recent.map((r, index) => <p key={index}>{readText(r, zone)}</p>)}
        </div>
      </details>
    </>)}
  </div>
}
