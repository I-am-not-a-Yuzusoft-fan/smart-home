import { useEffect, useState } from 'react'
import { Button } from '../../components/ui/button.tsx'
import { Input } from '../../components/ui/input.tsx'
import { useNow } from '../control/useNow.ts'
import { isQuiet, readQuiet, saveQuiet, validSchedule, type Inbox, type Quiet } from './household.ts'

export default function QuietHours({ admin, people }: { admin: boolean; people: Inbox['people'] }) {
  const [quiet, setQuiet] = useState<Quiet>()
  const [turnedOn, setTurnedOn] = useState(false)
  const [start, setStart] = useState('22:30')
  const [end, setEnd] = useState('07:00')
  const [backupId, setBackupId] = useState('')
  const [volume, setVolume] = useState('20')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [saving, setSaving] = useState(false)
  const [revision, setRevision] = useState(0)
  const now = useNow()
  useEffect(() => {
    let cancelled = false
    setError('')
    void readQuiet().then((value) => {
      if (cancelled) return
      setQuiet(value)
      setTurnedOn(!!value.start && !!value.end)
      setStart(value.start || '22:30')
      setEnd(value.end || '07:00')
      setVolume(String(value.volume ?? 20))
      setBackupId(value.backupId || '')
    }).catch(() => { if (!cancelled) setError('尚未读到安静时段设置。') })
    return () => { cancelled = true }
  }, [revision])

  if (!quiet) return error ? <div role="alert">{error}<Button onClick={() => setRevision((n) => n + 1)}>重试</Button></div>
    : <p role="status">正在读取安静时段…</p>

  const draft = { ...quiet, backupId, start: turnedOn ? start : '', end: turnedOn ? end : '', volume: volume ? Number(volume) : Number.NaN }
  const valid = validSchedule(draft)
  async function save() {
    if (!admin || !valid || saving) return
    setSaving(true)
    setError('')
    setNotice('')
    try {
      await saveQuiet(draft)
      setQuiet(draft)
      setNotice('已更新本家庭的安静时段。')
    } catch (e) {
      setError(e instanceof Error ? e.message : '未能保存，请重新读取。')
    } finally { setSaving(false) }
  }

  return (
    <section className="space-y-3 text-sm">
      <div className="space-y-1 rounded-md bg-bg-subtle p-3">
        <h3 className="font-semibold">{quiet.start ? isQuiet(quiet, now) ? '当前处于安静时段' : '已安排安静时段' : '未设置安静时段'}</h3>
        {quiet.start && <p>{quiet.start} 至 {quiet.start > quiet.end ? '次日 ' : ''}{quiet.end} · 音量上限 {quiet.volume}%</p>}
        <p className="text-xs leading-relaxed text-text-secondary">按住宅时区每天执行。限制调高音量，仍可调低或静音。接收站内安全提醒不受影响。</p>
      </div>
      {admin ? (
        <fieldset className="space-y-3" disabled={saving}>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={turnedOn} onChange={(e) => { setTurnedOn(e.target.checked); setNotice('') }} />
            启用每日安静时段
          </label>
          {turnedOn && <div className="grid gap-3 sm:grid-cols-3">
            <label className="grid gap-1">开始时间<Input type="time" value={start} onChange={(e) => { setStart(e.target.value); setNotice('') }} /></label>
            <label className="grid gap-1">结束时间<Input type="time" value={end} onChange={(e) => { setEnd(e.target.value); setNotice('') }} /></label>
            <label className="grid gap-1">音量上限 (%)<Input type="number" min="0" max="100" value={volume} onChange={(e) => { setVolume(e.target.value); setNotice('') }} /></label>
          </div>}
          {!valid && <p className="text-xs text-status-danger">请设置不同的起止时间和 0 到 100 的整数音量。</p>}
          {turnedOn && valid && start > end && <p className="text-xs text-text-secondary">将于次日 {end} 解除限制。</p>}
          <label className="grid gap-1">安全提醒备用接收人
            <select className="min-h-10 rounded-md border border-border-default bg-bg-surface px-2" value={backupId}
              onChange={(e) => { setBackupId(e.target.value); setNotice('') }}>
              <option value="">不设置</option>
              {people.filter((person) => person.canBackup).map((person) =>
                <option key={person.id} value={person.id}>{person.displayName}</option>)}
              {backupId && !people.some((p) => p.id === backupId && p.canBackup) &&
                <option value={backupId}>已选成员，待核对资格</option>}
            </select>
          </label>
          <p className="text-xs text-text-muted">若主要接收人 10 分钟内还未接手，备用成员下次同步站内消息时可看到提醒。无离线推送。</p>
          <Button disabled={!valid || saving} onClick={() => void save()}>{saving ? '正在保存…' : '保存家庭设置'}</Button>
        </fieldset>
      ) : <p className="text-xs text-text-muted">请联系管理员更改家庭设置。</p>}
      {error && <p role="alert" className="text-status-danger">{error}</p>}
      {notice && <p role="status" className="text-status-success">{notice}</p>}
    </section>
  )
}
