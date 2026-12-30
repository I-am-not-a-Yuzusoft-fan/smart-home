import { describe, expect, it } from 'vitest'
import type { AccessPolicy, Item, SessionUser } from '../../api/client.ts'
import { canWrite, describeWindow, makePolicy, restrictToRoom } from './access.ts'

const light: Item = { id: 'lamp', roomHash: 'lab', roomName: '书房', kind: 'device', typeKey: 'lamp', name: '主灯', x: 3, y: 1, rotation: 0 }
const person: SessionUser = {
  id: 'student', role: 'member', username: 'student', displayName: '学生', timeZone: 'Asia/Shanghai',
  householdId: 'family',
  policy: { restricted: true, grants: [
    { itemId: 'lamp', roomHash: 'lab', control: true, capabilities: ['on'], start: '22:30', end: '07:00' },
  ] },
}
const at = (time: string) => Date.parse('2026-12-30T' + time + ':00+08:00')

describe('按住宅当地时间和设备实际授权提供控制', () => {
  it('支持夜班跨午夜，起点开放，终点收回', () => {
    expect(canWrite(person, light, 'on', at('22:29'))).toBe(false)
    expect(canWrite(person, light, 'on', at('22:30'))).toBe(true)
    expect(canWrite(person, light, 'on', at('06:59'))).toBe(true)
    expect(canWrite(person, light, 'on', at('07:00'))).toBe(false)
    expect(describeWindow(person.policy!.grants[0])).toContain('次日')
  })
  it('权限收回、到期、换房、丢失归属、只读与未授予的能力均禁写', () => {
    const now = at('23:00')
    expect(canWrite(person, light, 'brightness', now)).toBe(false)
    expect(canWrite(person, { ...light, roomHash: 'living' }, 'on', now)).toBe(false)
    expect(canWrite(person, { ...light, roomHash: undefined }, 'on', now)).toBe(false)
    const policy = person.policy!
    expect(canWrite({ ...person, policy: { ...policy, expiresAt: new Date(now).toISOString() } }, light, 'on', now)).toBe(false)
    expect(canWrite({ ...person, policy: { restricted: true, grants: [] } }, light, 'on', now)).toBe(false)
    expect(canWrite({ ...person, policy: { restricted: true, grants: [{ ...policy.grants[0], control: false }] } }, light, 'on', now)).toBe(false)
  })
  it('房间批选以当前设备为准，不扩大已有授权，不收录普通家具和未分配物品', () => {
    const prior = person.policy!.grants
    const withRoom = restrictToRoom(prior, [light, { ...light, id: 'a' }, { ...light, id: 'b', roomHash: undefined }, { ...light, id: 'c', kind: 'furniture' }], 'lab', true)
    expect(withRoom).toEqual([...prior, { itemId: 'a', roomHash: 'lab', control: false }])
    expect(restrictToRoom(withRoom, [light, { ...light, id: 'a' }], 'lab', false)).toEqual([])
  })
  it('一次性访客必须有有限期与明确设备，避免保存无效或扩大的授权', () => {
    const now = at('11:00')
    const valid: AccessPolicy = { ...person.policy!, expiresAt: new Date(now + 3600000).toISOString() }
    expect(() => makePolicy(valid, true, now)).not.toThrow()
    expect(() => makePolicy(person.policy!, true, now)).toThrow('到期')
    expect(() => makePolicy({ ...valid, restricted: false }, true, now)).toThrow()
    expect(() => makePolicy({ ...valid, grants: [] }, true, now)).toThrow()
    expect(() => makePolicy({ ...valid, grants: [{ ...valid.grants[0], end: '22:30' }] }, true, now)).toThrow('时段')
    expect(() => makePolicy({ ...valid, expiresAt: new Date(now + 31 * 86400000).toISOString() }, true, now)).toThrow('30')
  })
})
