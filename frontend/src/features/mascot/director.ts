import type { ButlerEmotion } from '../../api/client.ts'

export type MascotMood = ButlerEmotion

export type MascotState = {
  mood: MascotMood
  speaking: boolean
  bubble: string | null
  nodTick: number
}

export type MascotEvent =
  | { type: 'BUTLER_THINKING' }
  | { type: 'BUTLER_FINISHED' }
  | { type: 'BUTLER_REPLY'; mood: MascotMood; bubble: string }
  | { type: 'COMMAND_OK'; summary?: string }
  | { type: 'COMMAND_REJECTED'; reason?: string }
  | { type: 'WS_RUN_NOTE'; note: string }
  | { type: 'WS_DISCONNECTED' }
  | { type: 'WS_RECONNECTED' }
  | { type: 'CLEAR_BUBBLE' }
  | { type: 'RESET_IDLE' }

export function createInitialMascotState(): MascotState {
  return {
    mood: '中性',
    speaking: false,
    bubble: null,
    nodTick: 0,
  }
}

/**
 * 纯状态机：根据管家回复、命令执行结果与只读 WS 事件驱动看板娘表情与气泡。
 * 与任何渲染器（Sprite / Spine / Live2D）彻底解耦，便于单测验证。
 */
export function reduceMascot(state: MascotState, event: MascotEvent): MascotState {
  switch (event.type) {
    case 'BUTLER_FINISHED':
      // An import, undo, cancellation or pending review may return without a
      // normal chat response. Preserve any later reply or connection alert.
      return state.speaking ? { ...state, mood: '中性', speaking: false, bubble: null } : state
    case 'BUTLER_THINKING':
      return {
        ...state,
        mood: '困惑',
        speaking: true,
        bubble: '正在理解你的指令…',
      }
    case 'BUTLER_REPLY':
      return {
        mood: event.mood,
        speaking: false,
        bubble: event.bubble,
        nodTick: state.nodTick + 1,
      }
    case 'COMMAND_OK':
      return {
        mood: '害羞',
        speaking: false,
        bubble: event.summary ?? '已完成执行，画布状态已同步。',
        nodTick: state.nodTick + 1,
      }
    case 'COMMAND_REJECTED':
      return {
        mood: '不满',
        speaking: false,
        bubble: event.reason ?? '该操作未通过安全校验，已拦截。',
        nodTick: state.nodTick + 1,
      }
    case 'WS_RUN_NOTE':
      return {
        mood: '请求',
        speaking: false,
        bubble: event.note,
        nodTick: state.nodTick + 1,
      }
    case 'WS_DISCONNECTED':
      return {
        mood: '惊讶',
        speaking: false,
        bubble: '实时连接暂时断开，正在自动重连…',
        nodTick: state.nodTick + 1,
      }
    case 'WS_RECONNECTED':
      return {
        mood: '中性',
        speaking: false,
        bubble: '实时连接已恢复同步。',
        nodTick: state.nodTick + 1,
      }
    case 'CLEAR_BUBBLE':
      return {
        ...state,
        bubble: null,
      }
    case 'RESET_IDLE':
      return {
        ...state,
        mood: '中性',
        speaking: false,
      }
  }
}

// Only compare live deltas. A snapshot or a repeated measurement is not a new alert.
export function homeNotice(key: string, value: unknown, before: unknown): MascotEvent | null {
  if (value === before) return null
  const alert = (bubble: string): MascotEvent => ({ type: 'BUTLER_REPLY', mood: '惊讶', bubble })
  if (key === 'smoke' && value === true) return alert('烟雾传感器已报警，请立即确认安全。')
  if (key === 'water_leak' && value === true) return alert('检测到漏水，请检查水源。')
  if (key === 'online' && value === false) return alert('有设备离线，请检查连接。')
  if (key === 'open' && value === true && before === false) return alert('检测到门窗开启，请留意。')
  if (typeof value !== 'number' || typeof before !== 'number') return null
  if (key === 'temperature' && value >= 35 && before < 35) return alert(`室温已升至 ${value} ℃，请留意。`)
  if (key === 'humidity' && value >= 80 && before < 80) return alert(`相对湿度已升至 ${value}%，可以考虑除湿。`)
  return null
}
