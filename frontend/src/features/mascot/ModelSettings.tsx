import { useEffect, useState } from 'react'
import { ArrowLeft, KeyRound, PlugZap } from 'lucide-react'
import { clearButlerModel, getButlerModel, probeButler, saveButlerModel, type ButlerModelStatus } from '../../api/client.ts'

const flash = 'deepseek-flash'
const field = 'mt-1 w-full rounded-md border border-border-default bg-bg-app px-2.5 py-2 text-text-primary focus:outline-accent'

export default function ModelSettings({ onBack }: { onBack: () => void }) {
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
      setNotice(clear ? '已恢复默认设置。' : '已保存。仍需在对话中逐次确认外发。')
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '操作失败，请重试。')
    } finally {
      setBusy(false)
    }
  }

  async function testConnection() {
    if (busy || !status?.configured) return
    setBusy(true)
    setNotice('正在测试已保存的模型连接…')
    try {
      const result = await probeButler()
      setNotice(result.ok ? `${result.model} · ${result.milliseconds} ms · ${result.detail}` : result.detail)
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '连接测试失败。')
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
        个人设置保存在本组应用服务端，仅供当前账号使用。默认由应用服务解析。若需外发，请在对话中输入提问，点「外发预览」并逐次确认。
      </p>
      <div role="status" className="text-[11px] text-text-primary">{notice}</div>
      <div className="mt-auto flex items-center gap-3">
        <button disabled={busy || (!key.trim() && !status?.personal)}
          className="flex-1 rounded-lg bg-accent py-2 font-medium text-accent-foreground transition-opacity hover:opacity-90 disabled:opacity-50">保存设置</button>
        {(status?.personal || !status) && <button type="button" disabled={busy} onClick={() => void update(true)}
          className="rounded-lg border border-border-default px-3 py-2 text-text-primary hover:bg-bg-subtle">清除配置</button>}
      </div>
      {status?.configured && <div className="flex items-center gap-2 border-t border-border-default pt-2">
        <p className="text-[11px] leading-relaxed">测速会向已保存的外部模型发送固定测试语句，可能产生费用。不会附加提问或设备信息。</p>
        <button type="button" disabled={busy} onClick={() => void testConnection()}
          className="flex min-h-9 shrink-0 items-center gap-1 rounded-lg border border-border-default px-2 hover:bg-bg-subtle disabled:opacity-45">
          <PlugZap size={13} />测速
        </button>
      </div>}
    </form>
  )
}
