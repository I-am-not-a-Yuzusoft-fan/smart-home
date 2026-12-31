import { randomId } from '../lib/randomId.ts'
import { toast } from 'sonner'
export type PlanHistory = { agentUndo?: boolean; undo: number; redo: number; dirty: boolean }
export const emptyHistory: PlanHistory = { undo: 0, redo: 0, dirty: false }

type EditPage = {
  id: string
  revision?: string
  pending: Promise<void>
  blocked: boolean
  hasHistory: boolean
  changed: (history: PlanHistory) => void
  problem: (message: string) => void
}

let page: EditPage | undefined

// 仅挂载的管理员页面记录历史，切换工作区不重建页面。
export function startPlanSession(changed: EditPage['changed'], problem: EditPage['problem']) {
  const id = randomId()
  const current: EditPage = { id, changed, problem, pending: Promise.resolve(), blocked: false, hasHistory: false }
  page = current
  return () => { if (page === current) page = undefined }
}

// A slow model must not apply its answer to a later manual edit on the same page.
export function capturePlanGuard() {
  const owner = page
  const revision = owner?.revision
  return () => !!owner && !!revision && owner === page && !owner.blocked && owner.revision === revision
}

const layoutWrite = /^\/api\/(?:walls|openings|rooms|items)(?:\/[^/]+)?$|^\/api\/plan(?:\/(?:underlay|history|selection))?$|^\/api\/items\/[^/]+\/mijia\/bind$|^\/api\/mijia\/placements$/
const transient = [502, 503, 504]

export function fetchApi(path: string, init: RequestInit) {
  const read = !init.method || init.method.toUpperCase() === 'GET'
  const deleteType = init.method?.toUpperCase() === 'DELETE' && path.startsWith('/api/item-types/')
  const planRead = path === '/api/plan' || path.split('?')[0] === '/api/items'
  const tracked = page && (read ? planRead : layoutWrite.test(path) || path === '/api/agent/plan' || deleteType) ? page : undefined
  if (!tracked) return send(path, init, read)

  // Only this page's layout requests wait for each other. Device control,
  // logout and other work must remain responsive during a large import.
  const guarded = new Headers(init.headers).has("X-Agent-Editor") || path === '/api/agent/plan' || path === '/api/mijia/placements' ||
    (path === '/api/plan/history' && new Headers(init.headers).has('X-Agent-Undo'))
  const expectedRevision = tracked.revision
  const result = tracked.pending.then(() => {
    if (guarded && tracked.revision !== expectedRevision) throw new Error('此页户型已变化，已中止 Agent 操作。')
    if (tracked !== page) throw new Error('户型页面已关闭，已取消排队的操作。')
    if (tracked.blocked && !read) throw new Error('请重新读取户型后再编辑。')
    return send(path, init, read, tracked)
  })
  tracked.pending = result.then(() => undefined, () => undefined)
  return result
}

async function send(path: string, init: RequestInit, read: boolean, tracked?: EditPage) {
  const headers = new Headers(init.headers)
  if (tracked) headers.set('X-Plan-Page', tracked.id)
  if (tracked?.revision) {
    headers.set('X-Plan-Revision', tracked.revision)
    if (headers.get('X-Agent-Confirm') === '1') headers.set('X-Agent-Confirm', tracked.revision)
  }

  // 写请求的响应可能在提交后丢失，不能自动重发。
  for (let attempt = 0; ; attempt++) {
    try {
      if (tracked && tracked !== page) throw new Error('户型页面已关闭，未发出请求。')
      const response = await fetch(path, { ...init, headers })
      // 后端用 503 + JSON 区分设备离线和等待回执超时。仅网关返回的非 JSON 错误按网络异常处理。
      if ((transient.includes(response.status) || response.status === 500) && !response.headers.get('Content-Type')?.includes('json')) {
        throw new TypeError('接口暂时不可用')
      }
      // 接收到响应头后，下载响应体期间也可能断线。
      const text = await response.text()
      if (tracked && tracked === page) {
        const state = response.headers.get('X-Plan-History')
        if (state === 'stale') {
          tracked.blocked = true
          tracked.hasHistory = false
          delete tracked.revision
          tracked.changed(emptyHistory)
          tracked.problem('户型已更改或当前服务没有本页撤销记录。请刷新页面后核对已保存内容。')
        } else if (response.ok) {
          const revision = response.headers.get('X-Plan-Revision')
          if (revision) tracked.revision = revision
          if (read && path === '/api/plan') tracked.blocked = false
          if (state) {
            if (tracked.hasHistory && response.headers.get('X-Plan-History-Rebased') === '1') {
              toast.info('当前服务已重新建立编辑记录。之前的操作无法在此撤销。', { id: 'plan-history-rebased' })
            }
            const history: PlanHistory = JSON.parse(state)
            tracked.hasHistory = history.undo > 0 || history.redo > 0 || history.dirty
            tracked.changed(history)
          }
        }
      }
      return { res: response, text }
    } catch (error) {
      if (!(error instanceof TypeError) || init.signal?.aborted) throw error
      if (!read || attempt >= 2) {
        const message = read ? '无法读取数据，请检查服务连接后重试。'
          : tracked ? '连接中断，保存结果未知。请重新读取户型后核对，避免重复操作。'
            : '连接中断，请先核对操作结果。'
        if (tracked && tracked === page) {
          if (!read) tracked.blocked = true
          tracked.problem(message)
        }
        throw new Error(message)
      }
      await new Promise(resolve => setTimeout(resolve, 300 * (attempt + 1)))
    }
  }
}
