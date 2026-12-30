import { describe, expect, it } from 'vitest'
import { actionsFor, isQuiet, pendingCount, validSchedule, type FamilyEvent, type Quiet } from './household.ts'

const quiet: Quiet = { start: '22:30', end: '07:00', volume: 20, timeZone: 'Asia/Shanghai' }

describe('安静时段与家庭消息', () => {
  it('住宅时区跨午夜，异地成员用其他时区看到的是同一时段', () => {
    const shanghai = (hour: string) => isQuiet(quiet, Date.parse('2026-07-01T' + hour + ':00+08:00'))
    expect(['22:29', '22:30', '06:59', '07:00'].map(shanghai)).toEqual([false, true, true, false])
    expect(isQuiet(quiet, Date.parse('2026-07-01T23:30:00+09:00'))).toBe(true)
    expect(isQuiet({ ...quiet, end: '', start: '' }, Date.now())).toBe(false)
  })
  it('时段必须成对生效，音量不可为空或超出范围', () => {
    expect(validSchedule(quiet)).toBe(true)
    expect(validSchedule({ ...quiet, end: quiet.start })).toBe(false)
    expect(validSchedule({ ...quiet, end: '' })).toBe(false)
    expect(validSchedule({ ...quiet, volume: Number.NaN })).toBe(false)
    expect(validSchedule({ ...quiet, volume: 101 })).toBe(false)
  })
  it('只接手收到的事项，不把发送结果误认为家人已确认', () => {
    const incoming = { status: 'sent', outgoing: false } as FamilyEvent
    const outgoing = { ...incoming, outgoing: true }
    expect(actionsFor(incoming)).toEqual(['delivered', 'accepted'])
    expect(actionsFor({ ...incoming, status: 'accepted' })).toEqual(['resolved'])
    expect(actionsFor(outgoing)).toEqual(['withdrawn'])
    expect(actionsFor({ ...outgoing, status: 'resolved' })).toEqual([])
    expect(actionsFor({ ...incoming, status: 'withdrawn' })).toEqual([])
    expect(pendingCount([incoming, outgoing, { ...incoming, status: 'resolved' }])).toBe(1)
  })
})
