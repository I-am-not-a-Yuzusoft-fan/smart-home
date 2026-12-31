import { useEffect, useState } from 'react'
import { KeyRound, Trash2 } from 'lucide-react'
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '../../components/ui/dialog.tsx'
import {
  clearButlerModel,
  getButlerModel,
  probeButler,
  saveButlerModel,
  providerLabels,
  type ButlerModelStatus,
} from '../../api/client.ts'
import { catalog, keyProviders, modelChangeEvent, type KeyProvider } from './ChatModels.tsx'

const button =
  'rounded-lg border border-border-default bg-bg-surface px-2.5 py-1.5 text-text-primary hover:bg-bg-subtle disabled:opacity-50'
export default function ModelSettings({ account, onBack }: { account?: string; onBack?: () => void }) {
  const [status, setStatus] = useState<ButlerModelStatus>()
  const [keys, setKeys] = useState<Partial<Record<KeyProvider, string>>>({})
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState<KeyProvider>()
  useEffect(() => {
    let live = true
    getButlerModel(account)
      .then((s) => {
        if (live) setStatus(s)
      })
      .catch(() => {
        if (live) setNotice('读取密钥状态失败，请重新打开。')
      })
    return () => {
      live = false
    }
  }, [account])
  async function update(provider: KeyProvider, action: 'test' | 'delete' | 'save', current?: ButlerModelStatus) {
    if (busy || !status) return
    setConfirm(undefined)
    setBusy(true)
    setNotice('')
    try {
      if (action === 'test') {
        if (!current?.configured) return
        const result = await probeButler(account, current)
        setNotice(providerLabels[provider] + ' · ' + (result.ok ? result.milliseconds + ' ms · ' : '') + result.detail)
        return
      }
      const key = keys[provider]?.trim()
      if (action === 'save' && !key) return
      const result =
        action === 'delete'
          ? await clearButlerModel(account, provider)
          : await saveButlerModel(current?.model ?? catalog[provider][0], key, account)
      setKeys((previous) => ({ ...previous, [provider]: '' }))
      setStatus(result)
      setNotice(providerLabels[provider] + (action === 'save' ? ' 密钥已保存' : ' 个人密钥已删除'))
      window.dispatchEvent(new Event(modelChangeEvent))
    } catch (e) {
      setNotice(e instanceof Error ? e.message : '操作失败，请重试。')
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="min-h-0 space-y-3 overflow-y-auto p-1 text-xs leading-relaxed text-text-secondary">
      {onBack && (
        <button className={button} type="button" onClick={onBack}>
          返回对话
        </button>
      )}
      {keyProviders.map((provider) => {
        const option =
          status?.providers?.find((o) => o.provider === provider) ??
          (status?.provider === provider ? status : undefined)
        const name = providerLabels[provider]
        return (
          <form
            key={provider}
            onSubmit={(e) => {
              e.preventDefault()
              void update(provider, 'save', option)
            }}
            className="space-y-2 rounded-xl border border-border-default bg-bg-app/50 p-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-1">
              <label htmlFor={'secret-' + provider} className="text-sm font-semibold text-text-primary">
                {name}
              </label>
              <span className={option?.configured ? 'text-accent' : 'text-text-muted'}>
                {!status
                  ? '正在读取…'
                  : option?.personal
                    ? '个人密钥已保存'
                    : option?.configured
                      ? '使用服务端配置'
                      : '未配置'}
              </span>
            </div>
            <div className="flex gap-2">
              <input
                className="min-w-0 flex-1 rounded-lg border border-border-default bg-bg-surface px-2 py-2 text-text-primary focus:outline-accent"
                aria-label={name + ' API Key'}
                id={'secret-' + provider}
                type="password"
                autoComplete="new-password"
                spellCheck={false}
                maxLength={512}
                disabled={!status || busy}
                placeholder={option?.personal ? '输入新密钥替换' : '输入 ' + name + ' API Key'}
                value={keys[provider] ?? ''}
                onChange={(e) => setKeys({ ...keys, [provider]: e.target.value })}
              />
              <button
                disabled={busy || !keys[provider]?.trim()}
                aria-label={'保存 ' + name + ' 密钥'}
                className="shrink-0 rounded-lg bg-accent px-3 font-medium text-accent-foreground disabled:opacity-50"
              >
                保存
              </button>
            </div>
            {option?.configured && (
              <div className="flex flex-wrap items-center justify-end gap-2">
                <button
                  type="button"
                  className={button}
                  disabled={busy || !!keys[provider]}
                  onClick={() => void update(provider, 'test', option)}
                >
                  测试已保存密钥
                </button>
                {option.personal && (
                  <button
                    type="button"
                    disabled={busy}
                    className="flex items-center gap-1 text-status-danger"
                    onClick={() => (confirm === provider ? void update(provider, 'delete') : setConfirm(provider))}
                  >
                    <Trash2 size={13} />
                    {confirm === provider ? '确认删除 ' + name : '删除密钥'}
                  </button>
                )}
                {confirm === provider && (
                  <button type="button" className={button} onClick={() => setConfirm(undefined)}>
                    取消
                  </button>
                )}
              </div>
            )}
          </form>
        )
      })}
      <div role="status" className="font-medium text-text-primary empty:hidden">
        {busy ? '正在处理…' : notice}
      </div>
      <p>三个密钥仅供当前账号使用。测试会发出简短请求，可能产生费用，不附带聊天或家庭数据。请勿把密钥发到聊天中。</p>
    </div>
  )
}
export function KeyDialog({ account, onClose }: { account: string; onClose: () => void }) {
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
      <DialogContent className="flex max-h-[92dvh] w-[95vw] max-w-md flex-col gap-3 p-4">
        <DialogTitle className="flex items-center gap-2">
          <KeyRound size={18} className="text-accent" />
          模型密钥
        </DialogTitle>
        <DialogDescription>各服务商单独保存。请在智能管家对话框选择服务商和模型版本。</DialogDescription>
        <ModelSettings account={account} />
      </DialogContent>
    </Dialog>
  )
}
