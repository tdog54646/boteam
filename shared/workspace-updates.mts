import { isCount } from './guards.mts'
import { readSegments, readTaskEvents } from './timeline-data.mts'
import type { WorkspaceSnapshot } from './renderer-models.mts'

// The desktop adds window-independent agent metadata and the feed revision at IPC time.
export type WorkspaceData = Omit<WorkspaceSnapshot, 'revision' | 'replies' | 'agentVersions' | 'agentUpdates'>

export type ReplyDelta = { chatId: string; id: string } & (
  | { text: string; segments: string | null; taskId?: never; events?: never }
  | { taskId: string; events: string; text?: never; segments?: never }
)
export type UpdateBatch = { since: number; revision: number; replies: ReplyDelta[] }
type ChatData = Pick<WorkspaceSnapshot, 'messages' | 'tasks'>
type WindowData = ChatData & Pick<WorkspaceSnapshot, 'sideChats' | 'revision'>

// Body and tool history change independently. Keep the last committed version
// of each even if a window misses notifications. Structural changes invalidate both.
export function workspaceFeed<T extends object>(snapshot: () => T) {
  const pending = new Map<string, { revision: number; reply: ReplyDelta }>()
  let revision = 0, floor = 0, started = performance.now()
  return {
    changed(reply?: ReplyDelta) {
      revision++
      // Refresh time-dependent fields (quota windows, stale items) on long streams.
      if (!reply || performance.now() - started >= 5000) {
        pending.clear()
        started = performance.now()
        floor = revision
      } else {
        const key = reply.taskId ? 'task:' + reply.taskId : 'text:' + reply.id
        pending.set(key, { revision, reply })
      }
    },
    read(since?: number): (T & { revision: number }) | UpdateBatch {
      // A manual refresh may have already consumed a coalesced notification.
      if (since === revision) return { since, revision, replies: [] }
      if (typeof since === 'number' && Number.isSafeInteger(since) && since >= floor && since < revision) {
        const replies = []
        for (const entry of pending.values()) if (entry.revision > since) replies.push(entry.reply)
        return { since, revision, replies }
      }
      return { ...snapshot(), revision }
    },
  }
}

// Copy only touched arrays and rows. A missing or replaced target means the
// renderer must reload, never synthesize a message or resurrect a deleted one.
export function applyReplyUpdates<T extends WindowData>(previous: T, { since, revision, replies }: UpdateBatch): T | null {
  if (previous.revision !== since || !isCount(revision) || revision < since) return null
  if (revision === since) return replies.length ? null : previous
  const next = { ...previous, revision }
  for (const { chatId, id, text, segments, taskId, events } of replies) {
    const side = previous.sideChats.findIndex(chat => chat.chatId === chatId)
    let target: ChatData = next, original: ChatData = previous
    if (side >= 0) {
      const before = previous.sideChats[side], current = next.sideChats[side]
      if (!before || !current) return null
      original = before
      if (next.sideChats === previous.sideChats) next.sideChats = previous.sideChats.slice()
      target = current === before ? (next.sideChats[side] = { ...before }) : current
    }
    const messages = target.messages
    const index = messages.findLastIndex(m => m.id === id && m.chatId === chatId && m.author === 'bot')
    const message = messages[index]
    if (!message) return null
    if (taskId !== undefined) {
      if (message.taskId !== taskId) return null
      const tasks = target.tasks
      const job = tasks.findLastIndex(t => t.id === taskId && t.chatId === chatId && t.status === 'running')
      // A snapshot can append an in-flight Bot context notice or resolve a
      // legacy agent name that isn't present in SQLite's raw event list.
      const task = tasks[job]
      if (!task || task.events?.some(e => e?.kind === 'botContext' || e?.agent)) return null
      const updated = readTaskEvents(events)
      if (!updated) return null
      if (tasks === original.tasks) target.tasks = tasks.slice()
      target.tasks[job] = { ...task, events: updated }
    } else {
      const updated = segments == null ? null : readSegments(segments)
      if (typeof text !== 'string' || (segments != null && !updated)) return null
      if (messages === original.messages) target.messages = messages.slice()
      target.messages[index] = { ...message, text, segments: updated }
    }
  }
  return next
}

// One read in flight and at most one trailing read. Never discard the only
// response just because a newer notification has arrived while IPC was busy.
export function queueRefresh<T>(update: (incremental: boolean) => T | Promise<T>) {
  let active = false, queued: (PromiseWithResolvers<T> & { incremental: boolean }) | null = null
  async function run(incremental: boolean): Promise<T> {
    active = true
    try { return await update(incremental) }
    finally {
      active = false
      if (queued) {
        const next = queued
        queued = null
        next.resolve(run(next.incremental))
      }
    }
  }
  return (incremental = false) => {
    if (!active) return run(incremental)
    queued ??= { ...Promise.withResolvers<T>(), incremental }
    queued.incremental &&= incremental
    return queued.promise
  }
}
