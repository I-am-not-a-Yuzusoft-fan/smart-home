import { useEffect, useState } from 'react'
import { ArrowLeft, KeyRound, PlugZap } from 'lucide-react'
import {
  clearButlerModel,
  getButlerModel,
  probeButler,
  saveButlerModel,
  type ButlerModelStatus,
  providerLabels,
} from '../../api/client.ts'

const flash = 'deepseek-flash'
const catalog = {
  deepseek: [flash, 'deepseek-v4-pro'],
  openai: ['gpt-4.1-mini', 'gpt-4.1'],
  gemini: ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite'],
}
type Provider = keyof typeof catalog
const providers = Object.keys(catalog) as Provider[]
const owner = (model: string) => providers.find((p) => catalog[p].includes(model)) ?? 'deepseek'
const field =
  'mt-1 w-full rounded-md border border-border-default bg-bg-app px-2.5 py-2 text-text-primary focus:outline-accent'

export default function ModelSettings({ onBack, account }: { account?: string; onBack?: () => void }) {
  const [status, setStatus] = useState<ButlerModelStatus>()
  const [model, setModel] = useState(flash)
  const provider = owner(model)
  const canReuse = status?.personal && status.provider === provider
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(true)
  const [notice, setNotice] = useState('正在读取设置…')

  useEffect(() => {
    let active = true
    getButlerModel(account)
      .then((result) => {
        if (!active) return
        setStatus(result)
        if (result.provider !== 'custom') setModel(result.model)
        setNotice('')
      })
      .catch(() => {
        if (active) setNotice('读取失败，请重试或重新保存。')
      })
      .finally(() => {
        if (active) setBusy(false)
      })
    return () => {
      active = false
    }
  }, [account])

  async function update(clear: boolean) {
    if (clear && !window.confirm('清除当前账号的模型和密钥，恢复服务端默认设置？')) return
    setBusy(true)
    try {
      const result = clear
        ? await clearButlerModel(account)
        : await saveButlerModel(model, key.trim() || undefined, account)
      setStatus(result)
      setModel(result.provider !== 'custom' ? result.model : flash)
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
      const result = await probeButler(account)
      setNotice(result.ok ? `${result.model} · ${result.milliseconds} ms · ${result.detail}` : result.detail)
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '连接测试失败。')
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4 text-xs text-text-secondary"
      onSubmit={(e) => {
        e.preventDefault()
        void update(false)
      }}
    >
      <div className="flex items-center justify-between">
        {onBack ? (
          <button type="button" onClick={onBack} className="flex items-center gap-1 font-medium text-text-primary">
            <ArrowLeft size={14} /> 返回对话
          </button>
        ) : (
          <strong className="text-sm text-text-primary">共享模型配置</strong>
        )}
        <span className="text-[11px] text-text-muted">
          {status?.personal ? '个人密钥已保存' : status?.configured ? '使用服务端配置' : '未配置个人密钥'}
        </span>
      </div>
      <div className="rounded-lg bg-bg-subtle p-3">
        <strong className="text-text-primary">
          {status?.configured ? '正在使用 ' + providerLabels[status.provider] + ' · ' + status.model : '当前仅本地处理'}
        </strong>
        <p className="mt-1 leading-relaxed">
          AI 控制、Agent、Dot 共用此设置。每次外发都需要单独确认。
          {provider === 'deepseek' ? '该选项使用文字和户型坐标。' : '该选项还支持经授权的缩略图。'}
        </p>
      </div>
      <label>
        供应商
        <select
          className={field}
          value={provider}
          disabled={busy}
          onChange={(e) => {
            setKey('')
            setNotice('')
            setModel(catalog[e.target.value as Provider][0])
          }}
        >
          {providers.map((p) => (
            <option key={p} value={p}>
              {providerLabels[p]}
            </option>
          ))}
        </select>
      </label>
      <label>
        模型
        <select className={field} value={model} disabled={busy} onChange={(e) => setModel(e.target.value)}>
          {catalog[provider].map((m) => (
            <option value={m} key={m}>
              {m}
            </option>
          ))}
        </select>
      </label>
      <label>
        <span className="flex items-center gap-1">
          <KeyRound size={13} /> API Key
        </span>
        <input
          type="password"
          autoComplete="new-password"
          maxLength={512}
          value={key}
          required={!canReuse}
          disabled={busy}
          className={field}
          placeholder={canReuse ? '已保存，留空沿用原密钥' : '输入 ' + providerLabels[provider] + ' API Key'}
          onChange={(e) => setKey(e.target.value)}
        />
      </label>
      <p className="text-[11px] leading-relaxed text-text-muted">
        仅当前账号使用，保存后替换原配置。跨供应商必须重新填写密钥。清除后恢复部署者配置。请勿在聊天中粘贴密钥。
      </p>
      <div role="status" className="text-[11px] text-text-primary">
        {notice}
      </div>
      <div className="mt-auto flex items-center gap-3">
        <button
          disabled={busy || (!key.trim() && !canReuse)}
          className="flex-1 rounded-lg bg-accent py-2 font-medium text-accent-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          保存设置
        </button>
        {(status?.personal || !status) && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void update(true)}
            className="rounded-lg border border-border-default px-3 py-2 text-text-primary hover:bg-bg-subtle"
          >
            清除配置
          </button>
        )}
      </div>
      {status?.configured && (
        <div className="flex items-center gap-2 border-t border-border-default pt-2">
          <p className="text-[11px] leading-relaxed">
            测速会向已保存的外部模型发送固定测试语句，可能产生费用。不会附加提问或设备信息。
          </p>
          <button
            type="button"
            disabled={busy}
            onClick={() => void testConnection()}
            className="flex min-h-9 shrink-0 items-center gap-1 rounded-lg border border-border-default px-2 hover:bg-bg-subtle disabled:opacity-45"
          >
            <PlugZap size={13} />
            测速
          </button>
        </div>
      )}
    </form>
  )
}
