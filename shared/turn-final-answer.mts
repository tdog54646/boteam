import type { TaskEvent, Segment } from './renderer-models.mts'

// The native task stores each tool's position as the number of text segments seen.
export function isMetaTaskEvent(event?: TaskEvent & { value?: string } | null) {
  if (!event) return false
  if (event.kind === 'meta' || event.kind === 'memoryReceipt' || event.kind === 'botContext') return true
  if (event.kind || event.callId || event.command || event.filePath || event.files?.length || event.url || event.agent) return false
  const text = typeof event.text === 'string' ? event.text : typeof event.value === 'string' ? event.value : ''
  return /^(?:Antigravity 已采用 |模型 \S+.*思考强度 |(?:Codex|Claude|Antigravity) 原生命令 · )/.test(text.trim())
}

export function turnTailSegment<T extends Pick<Segment, 'text'>>(segments: readonly T[], lastToolBoundary: number): T | null {
  return segments.findLast((segment, index) => index >= lastToolBoundary &&
    typeof segment?.text === 'string' && segment.text.trim()) ?? null
}

function arrayValue<T>(value: unknown): T[] {
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { return [] }
  }
  return Array.isArray(value) ? value : []
}

export function delegatedAnswer(message: { segments?: unknown; text?: unknown } | null | undefined, events: unknown) {
  const segments = arrayValue<Segment & { phase?: string }>(message?.segments)
  // Old messages have no coordinates for relating saved events to the reply.
  if (!segments.length) return typeof message?.text === 'string' && message.text.trim() ? message.text : ''
  let lastToolBoundary = -1
  for (const event of arrayValue<TaskEvent>(events)) {
    if (typeof event?.segment === 'number' && Number.isInteger(event.segment) && !isMetaTaskEvent(event))
      lastToolBoundary = Math.max(lastToolBoundary, event.segment)
  }
  const tail = turnTailSegment(segments, lastToolBoundary)
  return tail && (!tail.phase || tail.phase === 'final_answer') ? tail.text : ''
}

export function deliveryError(events?: TaskEvent[]) {
  return events?.findLast(event => /^无法(?:交付派工结果|续办委派)[：:]/.test(event?.text || ''))?.text || ''
}
