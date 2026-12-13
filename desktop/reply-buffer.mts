import { readSegments } from '../shared/timeline-data.mts'
import type { Segment } from '../shared/renderer-models.mts'
import type { AgentEvent } from './adapters/types.mts'
import type { ResumeClaim } from './workspace-types.mts'

type StoredReply = { text: string; segments: string | null }
interface ReplyHooks {
  commit: (body: StoredReply, firstText: boolean) => void
  failed: (cause: unknown) => void
}
import { redact, redactParts } from './native.mts'

// A native item may stream out of order, but a tool or a resumed turn
// permanently closes the preceding interval. Its segment numbers are stored
// in task events and used to locate the final answer for delegated work.
export function replyBuffer(previous: StoredReply | undefined, resume: Pick<ResumeClaim, 'chain'> | undefined,
  { commit, failed }: ReplyHooks) {
  const segments = previous?.segments ? readSegments(previous.segments) ?? [] : []
  if (!segments.length && previous?.text) segments.push({ id: 'prior', text: previous.text })
  const prefix = resume ? `continue-${resume.chain}-${segments.length}-` : ''
  const items = new Map<string, Segment>()
  let last: Segment | null = null, hasText = Boolean(previous?.text)
  function serialize() {
    // Separate paragraphs (including GFM tables) without doubling existing blank lines.
    const pieces = []
    let prior = ''
    for (const { text } of segments) {
      if (pieces.length) {
        const gap = text && prior && !prior.endsWith('\n\n') && !text.startsWith('\n\n')
          ? 2 - Number(prior.endsWith('\n')) - Number(text.startsWith('\n')) : 0
        pieces.push('\n'.repeat(gap))
      }
      pieces.push(text)
      if (text) prior = text
    }
    const safe = redactParts(pieces)
    return {
      text: safe.join(''),
      segments: segments.length ? JSON.stringify(segments.map((s, i) => ({
        id: redact(s.id).slice(0, 160),
        text: safe[i * 2],
        ...(s.phase && { phase: redact(s.phase).slice(0, 64) }),
      }))) : null,
    }
  }

  let timer: NodeJS.Timeout | undefined, nextFlush = 0, needsFirstText = true
  function flush() {
    if (!timer) return
    clearTimeout(timer)
    timer = undefined
    try {
      const body = serialize()
      commit(body, needsFirstText)
      // The navigator begins tracking a reply only when it has visible text.
      needsFirstText &&= !/\S/.test(body.text)
      nextFlush = performance.now() + 65
    } catch (error) {
      // A timer runs outside the native adapter's promise chain.
      failed(error)
    }
  }

  return {
    boundary(meta: boolean) {
      if (!meta) {
        items.clear()
        last = null
      }
      return segments.length
    },
    append({ value, itemId, phase }: Extract<AgentEvent, {type: 'text'}>) {
      const text = String(value)
      const key = typeof itemId === 'string' && itemId
      let part = key ? items.get(key) : last
      if (!part) {
        part = { id: key ? prefix + key : 'seg-' + segments.length, text: '' }
        if (key) items.set(key, part)
        segments.push(part)
        last = part
      }
      if (phase && !part.phase) part.phase = phase
      part.text += text
      // Respond after a frame of silence and coalesce sustained bursts.
      timer ??= setTimeout(flush, Math.max(16, nextFlush - performance.now()))
      const first = !hasText && text.length > 0
      hasText ||= first
      return first
    },
    flush,
    finish() {
      clearTimeout(timer)
      timer = undefined
      return serialize()
    },
  }
}
