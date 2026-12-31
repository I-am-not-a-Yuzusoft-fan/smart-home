import { describe, expect, it } from 'vitest'
import { createInitialMascotState, homeNotice, reduceMascot } from './director.ts'

describe('MascotDirector state machine', () => {
  it('transitions through thinking -> reply -> idle cleanly', () => {
    const s0 = createInitialMascotState()
    expect(s0.mood).toBe('中性')
    expect(s0.speaking).toBe(false)

    const s1 = reduceMascot(s0, { type: 'BUTLER_THINKING' })
    expect(s1.mood).toBe('困惑')
    expect(s1.speaking).toBe(true)

    expect(reduceMascot(s1, {type:'BUTLER_FINISHED'})).toMatchObject({speaking:false,bubble:null})
    const alert = reduceMascot(s1, {type:'WS_DISCONNECTED'})
    expect(reduceMascot(alert, {type:'BUTLER_FINISHED'})).toBe(alert)
    const s2 = reduceMascot(s1, { type: 'BUTLER_REPLY', mood: '惊讶', bubble: '高危批量操作需二次确认' })
    expect(s2.mood).toBe('惊讶')
    expect(s2.speaking).toBe(false)
    expect(s2.bubble).toBe('高危批量操作需二次确认')
    expect(s2.nodTick).toBe(1)

    const s3 = reduceMascot(s2, { type: 'CLEAR_BUBBLE' })
    expect(s3.bubble).toBeNull()
    expect(s3.mood).toBe('惊讶')

    const s4 = reduceMascot(s3, { type: 'RESET_IDLE' })
    expect(s4.mood).toBe('中性')
  })

  it('reacts to WS disconnect / reconnect / run note and command rejection', () => {
    let s = createInitialMascotState()
    s = reduceMascot(s, { type: 'WS_DISCONNECTED' })
    expect(s.mood).toBe('惊讶')
    expect(s.bubble).toContain('断开')

    s = reduceMascot(s, { type: 'WS_RECONNECTED' })
    expect(s.mood).toBe('中性')

    s = reduceMascot(s, { type: 'WS_RUN_NOTE', note: '室外 34℃，自动按舒适目标 26℃ 制冷' })
    expect(s.mood).toBe('请求')
    expect(s.bubble).toContain('26℃')

    s = reduceMascot(s, { type: 'COMMAND_REJECTED', reason: '参数越界' })
    expect(s.mood).toBe('不满')
    expect(s.bubble).toBe('参数越界')
  })
})

describe('家居提醒', () => {
  it('仅在设备状态变化或测量值越过阈值时提醒', () => {
    expect(homeNotice('temperature', 35, 34)?.type).toBe('BUTLER_REPLY')
    expect(homeNotice('temperature', 36, 35)).toBeNull()
    expect(homeNotice('humidity', 85, 70)).toMatchObject({ mood: '惊讶' })
    expect(homeNotice('open', true, false)).toMatchObject({ mood: '惊讶' })
    expect(homeNotice('smoke', true, true)).toBeNull()
    expect(homeNotice('smoke', true, false)).toMatchObject({ mood: '惊讶' })
    expect(homeNotice('on', true, false)).toBeNull()
  })
})
