import { randomId } from '../lib/randomId.ts'
export type PlanHistory = { undo: number; redo: number; dirty: boolean }
export const emptyHistory: PlanHistory = { undo: 0, redo: 0, dirty: false }

type EditPage = {
  id: string
  changed: (history: PlanHistory) => void
  problem: (message: string) => void
}

let page: EditPage | undefined

// 仅挂载的管理员页面记录历史，切换工作区不重建页面。
export function startPlanSession(changed: EditPage['changed'], problem: EditPage['problem']) {
  const id = randomId()
  const current = { id, changed, problem }
  page = current
  return () => { if (page === current) page = undefined }
}

const layoutWrite = /^\/api\/(?:walls|openings|rooms|items)(?:\/[^/]+)?$|^\/api\/plan(?:\/(?:underlay|history|selection))?$/
const transient = [502, 503, 504]

export async function fetchApi(path: string, init: RequestInit) {
  const read = !init.method || init.method.toUpperCase() === 'GET'
  const deleteType = init.method?.toUpperCase() === 'DELETE' && path.startsWith('/api/item-types/')
  const tracked = page && (read ? path === '/api/plan' : layoutWrite.test(path) || path === '/api/agent/plan' || deleteType) ? page : undefined
  const headers = new Headers(init.headers)
  if (tracked) headers.set('X-Plan-Page', tracked.id)

  // 写请求的响应可能在提交后丢失，不能自动重发。
  for (let attempt = 0; ; attempt++) {
    try {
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
          tracked.changed(emptyHistory)
          tracked.problem('户型已在其他页面更改，或本次历史已失效。请刷新页面后继续编辑。')
        } else if (state) tracked.changed(JSON.parse(state))
      }
      return { res: response, text }
    } catch (error) {
      if (!(error instanceof TypeError) || init.signal?.aborted) throw error
      if (!read || attempt >= 2) {
        const message = read ? '无法读取数据，请检查服务连接后重试。'
          : tracked ? '连接中断，保存结果未知。请重新读取户型后核对，避免重复操作。'
            : '连接中断，请先核对操作结果。'
        if (tracked && tracked === page) tracked.problem(message)
        throw new Error(message)
      }
      await new Promise(resolve => setTimeout(resolve, 300 * (attempt + 1)))
    }
  }
}
