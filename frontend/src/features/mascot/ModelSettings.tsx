import { useEffect, useState } from 'react'
import { ArrowLeft, KeyRound } from 'lucide-react'
import { clearButlerModel, getButlerModel, saveButlerModel, type ButlerModelStatus } from '../../api/client.ts'

const flash = 'deepseek-flash'
const field = 'mt-1 w-full rounded-md border border-border-default bg-bg-app px-2.5 py-2 text-text-primary focus:outline-accent'

export default function ModelSettings({ onBack, onChange }: { onBack: () => void; onChange: () => void }) {
  const [status, setStatus] = useState<ButlerModelStatus>()
  const [model, setModel] = useState(flash)
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(true)
  const [notice, setNotice] = useState('正在读取设置…')

  useEffect(() => {
    let active = true
    getButlerModel().then((result) => {
      if (!active) return
      setStatus(result)
      if (result.personal) setModel(result.model)
      setNotice('')
    }).catch(() => {
      if (active) setNotice('读取失败，请重试或重新保存。')
    }).finally(() => {
      if (active) setBusy(false)
    })
    return () => { active = false }
  }, [])

  async function update(clear: boolean) {
    if (clear && !window.confirm('清除当前账号的模型和密钥，恢复服务端默认设置？')) return
    setBusy(true)
    try {
      const result = clear ? await clearButlerModel() : await saveButlerModel(model, key.trim() || undefined)
      setStatus(result)
      setModel(result.personal ? result.model : flash)
      setKey('')
      setNotice(clear ? '已恢复默认设置。' : '已保存。可点上方「测速」验证连接。')
      onChange()
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '操作失败，请重试。')
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4 text-xs text-text-secondary"
      onSubmit={(e) => { e.preventDefault(); void update(false) }}>
      <div className="flex items-center justify-between">
        <button type="button" onClick={onBack} className="flex items-center gap-1 font-medium text-text-primary">
          <ArrowLeft size={14} /> 返回对话
        </button>
        <span className="text-[11px] text-text-muted">
          {status?.personal ? '个人密钥已保存' : status?.configured ? '使用服务端配置' : '未配置个人密钥'}
        </span>
      </div>
      <div className="rounded-lg bg-bg-subtle p-3">
        <strong className="text-text-primary">DeepSeek 官方接口</strong>
        <p className="mt-1 font-mono text-[11px]">https://api.deepseek.com/chat/completions</p>
      </div>
      <label>模型
        <select className={field} value={model} disabled={busy} onChange={(e) => setModel(e.target.value)}>
          <option value={flash}>DeepSeek V4.1 Flash</option>
          <option value="deepseek-v4-pro">DeepSeek V4 Pro</option>
        </select>
      </label>
      <label>
        <span className="flex items-center gap-1"><KeyRound size={13} /> API Key</span>
        <input type="password" autoComplete="new-password" maxLength={512} value={key}
          required={!status?.personal} disabled={busy} className={field}
          placeholder={status?.personal ? '已保存，留空沿用原密钥' : '输入 DeepSeek API Key'}
          onChange={(e) => setKey(e.target.value)} />
      </label>
      <p className="text-[11px] leading-relaxed text-text-muted">
        设置保存在本机服务端，仅当前账号使用，重启后仍有效。回到对话勾选「允许外部模型」后才会发送指令。
      </p>
      <div role="status" className="text-[11px] text-text-primary">{notice}</div>
      <div className="mt-auto flex items-center gap-3">
        <button disabled={busy || (!key.trim() && !status?.personal)}
          className="flex-1 rounded-lg bg-accent py-2 font-medium text-white disabled:opacity-50">保存设置</button>
        {(status?.personal || !status) && <button type="button" disabled={busy} onClick={() => void update(true)}
          className="rounded-lg border border-border-default px-3 py-2 hover:bg-bg-subtle">清除配置</button>}
      </div>
    </form>
  )
}
