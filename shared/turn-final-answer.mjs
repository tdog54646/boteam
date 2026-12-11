// The native task stores each tool's position as the number of text segments seen.
export function isMetaTaskEvent(event) {
  if (!event) return false
  if (event.kind === 'meta' || event.kind === 'memoryReceipt' || event.kind === 'botContext') return true
  if (event.kind || event.callId || event.command || event.filePath || event.files?.length || event.url || event.agent) return false
  const text = typeof event.text === 'string' ? event.text : typeof event.value === 'string' ? event.value : ''
  return /^(?:Antigravity 已采用 |模型 \S+.*思考强度 |(?:Codex|Claude|Antigravity) 原生命令 · )/.test(text.trim())
}

export function turnTailSegment(segments, lastToolBoundary) {
  const index = segments.findLastIndex(segment => typeof segment?.text === 'string' && segment.text.trim())
  return index >= 0 && index >= lastToolBoundary ? segments[index] : null
}

function arrayValue(value) {
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { return [] }
  }
  return Array.isArray(value) ? value : []
}

export function delegatedAnswer(message, events) {
  const segments = arrayValue(message?.segments)
  // Old messages have no coordinates for relating saved events to the reply.
  if (!segments.length) return typeof message?.text === 'string' && message.text.trim() ? message.text : ''
  let lastToolBoundary = -1
  for (const event of arrayValue(events)) {
    if (Number.isInteger(event?.segment) && !isMetaTaskEvent(event))
      lastToolBoundary = Math.max(lastToolBoundary, event.segment)
  }
  const tail = turnTailSegment(segments, lastToolBoundary)
  return tail && (!tail.phase || tail.phase === 'final_answer') ? tail.text : ''
}
