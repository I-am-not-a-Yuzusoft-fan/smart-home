import { describe, expect, it } from 'vitest'
import type { ItemType } from '../../api/client.ts'
import type { LiveState } from '../../store/liveState.ts'
import { draftNeedsReview, editControlDraft, liveValuesFor, mergeControlValues, stampedSummary, stateSummary } from './live.ts'

it('连续调光只保留最终草稿，家人更新后仍需按第一次看到的微秒版本核对', () => {
  const start = { value: 30, ts: '2026-12-30T09:00:00.123456Z' }
  const later = { value: 30, ts: '2026-12-30T09:00:00.123457Z' }
  const draft = editControlDraft(undefined, 50, start)
  const final = editControlDraft(draft, 70, later)
  expect(final.value).toBe(70)
  expect(draftNeedsReview(final, start)).toBe(false)
  expect(draftNeedsReview(final, later)).toBe(true)
})

const sensorType: ItemType = {
  key: 'sensor_th',
  kind: 'device',
  name: '温湿度传感器',
  icons: 'sensor',
  defaultWidth: 8,
  defaultDepth: 8,
  mount: 'floor',
  capabilitiesVersion: 1,
  capabilities: [
    { key: 'temperature', name: '温度', type: 'number', unit: '℃', writable: false, history: true },
    { key: 'humidity', name: '湿度', type: 'number', unit: '%RH', writable: false, history: true },
  ],
}

const lightType: ItemType = {
  key: 'ceiling_light',
  kind: 'device',
  name: '吸顶灯',
  icons: 'light',
  defaultWidth: 40,
  defaultDepth: 40,
  mount: 'ceiling',
  capabilitiesVersion: 1,
  capabilities: [
    { key: 'on', name: '开关', type: 'bool', writable: true, history: true },
    { key: 'brightness', name: '亮度', type: 'number', unit: '%', min: 0, max: 100, writable: true, history: true },
  ],
}

describe('实时状态格式化与过期一致性（F4 三处一致）', () => {
  it('超时上报中即使保留上一次的开关值也不开放快捷控制', () => {
    const state = { itemId: 'lamp', capabilityKey: 'on', source: 'timeout', ts: '2026-12-30T09:00:00Z', value: true }
    expect(liveValuesFor({ 'lamp:on': state }, 'lamp', lightType)).toEqual({})
  })
  it('显示实际摘要对应的时间，亮度变更不刷新开关时间，未知状态不显示伪时间', () => {
    const time = new Date(2026, 10, 24, 9, 35, 2)
    const timestamp = (key: string) => key === 'on' ? time.toISOString() : new Date(+time + 30_000).toISOString()
    const state = { on: false, brightness: 30 }
    expect(stampedSummary(lightType, state, timestamp, +time)).toEqual({ label: '关', time: '09:35:02' })
    expect(stampedSummary(lightType, state, timestamp, +time + 86400000).time).toBe('11-24 09:35')
    expect(stampedSummary(lightType, { brightness: 30 }, timestamp, +time)).toEqual({ label: '状态未知', time: '' })
  })
  it('门锁与缺失读数用人能看懂的状态，不能把未知当成关', () => {
    const type: ItemType = { ...lightType, capabilities: [{ ...lightType.capabilities[0], key: 'locked', name: '上锁' }] }
    expect(stateSummary(type, { locked: true })).toBe('已上锁')
    expect(stateSummary(type, { locked: false })).toBe('未上锁')
    expect(stateSummary(type, { locked: null })).toBe('状态未知')
    expect(stateSummary(lightType, { brightness: 80 })).toBe('状态未知')
    expect(stateSummary(lightType, { on: 'unavailable' })).toBe('状态未知')
  })

  it('传感值不可用或格式错误时不拼接单位或推断有人', () => {
    expect(stateSummary(sensorType, { temperature: 'unavailable' })).toBe('不可用')
    expect(stateSummary(sensorType, { temperature: NaN })).toBe('不可用')
  })
  it('只读传感器超过 60 秒未更新时，liveValuesFor 不返回过期读数，摘要显示不可用', () => {
    const now = Date.parse('2026-11-24T12:00:00Z')
    const staleTs = new Date(now - 61_000).toISOString()
    const states: Record<string, LiveState> = {
      'sensor-1:temperature': {
        itemId: 'sensor-1',
        capabilityKey: 'temperature',
        value: 25.5,
        source: 'device',
        ts: staleTs,
      },
    }
    const values = liveValuesFor(states, 'sensor-1', sensorType, now)
    expect(values.temperature).toBeUndefined()
    expect(stateSummary(sensorType, values)).toBe('不可用')
  })

  it('可写设备即使超过 60 秒未操作仍正常显示最新状态', () => {
    const now = Date.parse('2026-11-24T12:00:00Z')
    const oldTs = new Date(now - 3600_000).toISOString()
    const states: Record<string, LiveState> = {
      'light-1:on': {
        itemId: 'light-1',
        capabilityKey: 'on',
        value: true,
        source: 'manual',
        ts: oldTs,
      },
    }
    const values = liveValuesFor(states, 'light-1', lightType, now)
    expect(values.on).toBe(true)
    expect(stateSummary(lightType, values)).toBe('开')
  })

  it('控制面板本地未提交的草稿值不被 WS 推送的旧 live 值覆写', () => {
    const merged = mergeControlValues(
      { on: false, brightness: 40 },
      { on: true, brightness: 80 },
      { brightness: 50 },
    )
    expect(merged.on).toBe(true)
    expect(merged.brightness).toBe(50)
  })
})
