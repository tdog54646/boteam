import { applySections, type SectionData, type SectionUpdate, type WorkspaceSection } from './workspace-sections.mts'
import { isCount, isRecord } from './guards.mts'
import { readSegments, readTaskEvents } from './timeline-data.mts'
import type { WorkspaceSnapshot } from './renderer-models.mts'

// The desktop adds window-independent agent metadata and the feed revision at IPC time.
export type WorkspaceData = Omit<WorkspaceSnapshot, 'revision' | 'replies' | 'agentVersions' | 'agentUpdates'>

export type ReplyDelta = { chatId: string; id: string } & (
  | { text: string; segments: string | null; taskId?: never; events?: never }
  | { taskId: string; events: string; text?: never; segments?: never }
)
export type WorkspaceChange = ReplyDelta | WorkspaceSection
export type UpdateBatch = { since: number; revision: number; replies: ReplyDelta[]; sections?: SectionUpdate[] }
type ChatData = Pick<WorkspaceSnapshot, 'messages' | 'tasks'>
type WindowData = ChatData & Pick<WorkspaceSnapshot, 'sideChats' | 'revision'>

// Body and tool history change independently. Keep the last committed version
// of each even if a window misses notifications. Structural changes invalidate both.
export function workspaceFeed<T extends object>(snapshot: () => T, readSection?: (section: WorkspaceSection) => SectionUpdate) {
  const sections = new Map<WorkspaceSection, number>()
  const pending = new Map<string, { revision: number; reply: ReplyDelta }>()
  let revision = 0, floor = 0, started = performance.now()
  return {
    changed(change?: WorkspaceChange) {
      revision++
      // Refresh time-dependent fields (quota windows, stale items) on long streams.
      if (!change || performance.now() - started >= 5000) {
        pending.clear()
        sections.clear()
        started = performance.now()
        floor = revision
      } else if (typeof change === 'string') {
        sections.set(change, revision)
      } else {
        const reply = change
        const key = reply.taskId ? 'task:' + reply.taskId : 'text:' + reply.id
        pending.set(key, { revision, reply })
      }
    },
    read(since?: number, includeSections = false): (T & { revision: number }) | UpdateBatch {
      // A manual refresh may have already consumed a coalesced notification.
      if (since === revision) return { since, revision, replies: [] }
      if (typeof since === 'number' && Number.isSafeInteger(since) && since >= floor && since < revision) {
        const updates = []
        for (const [section, at] of sections) {
          if (at <= since) continue
          // Old callers know only reply deltas. Never advance them past an unseen change.
          if (includeSections !== true || !readSection) return { ...snapshot(), revision }
          updates.push(readSection(section))
        }
        const replies = []
        for (const entry of pending.values()) if (entry.revision > since) replies.push(entry.reply)
        return updates.length ? { since, revision, replies, sections: updates } : { since, revision, replies }
      }
      return { ...snapshot(), revision }
    },
  }
}

export function applyWorkspaceUpdates<T extends WindowData & SectionData>(previous: T, batch: UpdateBatch): T | null {
  if (!isRecord(batch) || !Array.isArray(batch.replies)) return null
  if (batch.revision !== batch.since && !batch.replies.length && !batch.sections?.length) return null
  const { sections, ...replyBatch } = batch
  const next = applyReplyUpdates(previous, replyBatch)
  if (!next || sections === undefined) return next
  if (next === previous || !applySections(next, sections)) return null
  return next
}

// Copy only touched arrays and rows. A missing or replaced target means the
// renderer must reload, never synthesize a message or resurrect a deleted one.
export function applyReplyUpdates<T extends WindowData>(previous: T, { since, revision, replies, sections }: UpdateBatch): T | null {
  if (sections !== undefined || !Array.isArray(replies)) return null
  if (previous.revision !== since || !isCount(revision) || revision < since) return null
  if (revision === since) return replies.length ? null : previous
  const next = { ...previous, revision }
  for (const reply of replies) {
    if (!isRecord(reply)) return null
    const { chatId, id, text, segments, taskId, events } = reply
    if (typeof chatId !== 'string' || typeof id !== 'string') return null
    if (taskId !== undefined && (typeof taskId !== 'string' || typeof events !== 'string' ||
      text !== undefined || segments !== undefined)) return null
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
      if (typeof text !== 'string' || events !== undefined || (segments !== null && typeof segments !== 'string')) return null
      const updated = segments === null ? null : readSegments(segments)
      if (segments !== null && !updated) return null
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
