import { request } from '../../api/client.ts'
import { inWindow } from '../access/access.ts'

export type Quiet = { start: string; end: string; volume: number; timeZone: string; backupId?: string }
export function validSchedule(value: Quiet) {
  const time = /^([01]\d|2[0-3]):[0-5]\d$/
  return Number.isInteger(value.volume) && value.volume >= 0 && value.volume <= 100 &&
    ((!value.start && !value.end) || (time.test(value.start) && time.test(value.end) && value.start !== value.end))
}
export function isQuiet(value: Quiet, now: number) {
  return inWindow(now, value.timeZone, value.start, value.end)
}

export type MessageKind = 'arrived' | 'safe'
export type MessageStatus = 'sent' | 'delivered' | 'accepted' | 'resolved' | 'withdrawn'
export type FamilyEvent = {
  id: string
  kind: MessageKind | 'warning'
  from: string
  to: string
  fromId?: string
  toId?: string
  message: string
  createdAt: string
  status: MessageStatus
  outgoing: boolean
}
export type Inbox = {
  people: { id: string; displayName: string; canBackup?: boolean }[]
  events: FamilyEvent[]
  paused: boolean
}

export function actionsFor(event: FamilyEvent): MessageStatus[] {
  if (event.status === 'resolved' || event.status === 'withdrawn') return []
  if (event.outgoing) return ['withdrawn']
  if (event.status === 'sent') return ['delivered', 'accepted']
  if (event.status === 'delivered') return ['accepted']
  return event.status === 'accepted' ? ['resolved'] : []
}

export function pendingCount(events: FamilyEvent[]) {
  return events.filter((ev) => !ev.outgoing && actionsFor(ev).length).length
}

const inboxPath = '/api/household/inbox'
const quietPath = '/api/household/quiet'
export const readInbox = (signal: AbortSignal) => request<Inbox>(inboxPath, { signal })
export const postMessageToMember = (to: string, kind: MessageKind) =>
  request<void>(inboxPath, { method: 'POST', body: JSON.stringify({ to, kind }) })
export const setMessageStatus = (id: string, status: MessageStatus) =>
  request<void>(inboxPath + '/' + encodeURIComponent(id), { method: 'PUT', body: JSON.stringify({ status }) })
export const pauseCheckIn = (paused: boolean) =>
  request<void>(inboxPath, { method: 'PUT', body: JSON.stringify({ paused }) })
export const readQuiet = () => request<Quiet>(quietPath)
export const saveQuiet = (quiet: Quiet) =>
  request<void>(quietPath, { method: 'PUT', body: JSON.stringify(quiet) })
