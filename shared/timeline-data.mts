import { isRecord, storedJson } from './guards.mts'
import type { Segment, TaskEvent } from './renderer-models.mts'

function rows<T>(text: string, valid: (row: unknown) => row is T): T[] | null {
  if (text === '[]') return []
  const data = storedJson(text)
  return Array.isArray(data) && data.every(valid) ? data : null
}

export function readRecipients(text: string) {
  return rows(text, (value): value is string => typeof value === 'string' && value.length > 0)
}

type StoredSegment = Omit<Segment, 'id'> & {id?: string}

export function isStoredSegment(item: unknown): item is StoredSegment {
  return isRecord(item) && typeof item.text === 'string' &&
    (item.id === undefined || typeof item.id === 'string') &&
    (item.phase === undefined || typeof item.phase === 'string')
}

export function readSegments(text: string): Segment[] | null {
  const segments = rows(text, isStoredSegment)
  if (!segments) return null
  if (segments.every((s): s is Segment => s.id !== undefined)) return segments
  // A tool's index counts blank segments too. Complete the old IDs in place order.
  return segments.map((s, index) => ({...s, id: s.id ?? 'seg-' + index}))
}

// Older tools saved a line of text instead of an object. Keep the original
// representation for writes and normalize only the copies sent to a window.
export function isStoredEvent(item: unknown): item is TaskEvent | string {
  return typeof item === 'string' || isRecord(item)
}

export function storedEvents(text: string) {
  return rows(text, isStoredEvent)
}

export function readTaskEvents(text: string): TaskEvent[] | null {
  const events = storedEvents(text)
  if (!events) return null
  if (events.every(item => typeof item !== 'string')) return events
  return events.map(item => typeof item === 'string' ? {text: item} : item)
}
