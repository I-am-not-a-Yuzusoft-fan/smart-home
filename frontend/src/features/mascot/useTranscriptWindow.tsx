import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'

// Limit rendering independently of session retention and model input. A turn
// outside the current viewport still participates in an authorized request.
const batch = 96
export function useTranscriptWindow<T extends { privateRevision?: number }>(
  messages: T[],
  revision: number | undefined,
  log: RefObject<HTMLDivElement | null>,
  scope: string | number,
) {
  const items = useMemo(
    () => messages.filter((m) => m.privateRevision === undefined || m.privateRevision === revision),
    [messages, revision],
  )
  const [range, setRange] = useState({ scope, count: batch })
  const anchor = useRef<{ element: HTMLDivElement; distance: number } | undefined>(undefined)
  const count = range.scope === scope ? range.count : batch
  const start = Math.max(0, items.length - count)
  const earlier = () => {
    const element = log.current
    if (!element) return
    anchor.current = { element, distance: element.scrollHeight - element.scrollTop }
    setRange({ scope, count: count + batch })
  }
  useLayoutEffect(() => {
    const pending = anchor.current
    anchor.current = undefined
    if (pending && pending.element === log.current) {
      pending.element.scrollTop = pending.element.scrollHeight - pending.distance
    }
  }, [range, log])
  return {
    rows: items.slice(start),
    start,
    more: start > 0 && (
      <button
        type="button"
        className="mx-auto block rounded-lg border border-border-default px-3 py-2 text-xs text-text-secondary hover:text-accent focus-visible:ring-2 focus-visible:ring-accent"
        onClick={earlier}
        aria-label="显示更早的消息"
      >
        显示更早的消息（还有 {start} 条）
      </button>
    ),
  }
}
