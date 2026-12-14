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
export type WorkspaceChange = ReplyDelta | WorkspaceSection | { chatIds: string[] }
export type UpdateBatch = { since: number; revision: number; replies: ReplyDelta[]; sections?: SectionUpdate[] }
type ChatData = Pick<WorkspaceSnapshot, 'messages' | 'tasks'>
type WindowData = ChatData & Pick<WorkspaceSnapshot, 'sideChats' | 'revision'>

export interface ScopedChanges extends UpdateBatch {
  chatIds: string[]
  sections: SectionUpdate[]
}

// Both protocols share the same coalesced reply cache. The scope journal
// keeps only IDs and watermarks. Never persist raw messages or tool payloads.
export function workspaceFeed<T extends object>(
  snapshot: () => T,
  readSection?: (section: WorkspaceSection) => SectionUpdate,
  now: () => number = () => performance.now()
) {
  const sections = new Map<WorkspaceSection, number>(),
    chats = new Map<string, number>()
  // History order outlives the short reply journal. Expiring an idle batch
  // must not invalidate an unchanged page at the reader's scroll position.
  const orders = new Map<string, number>()
  let globalOrder = 0
  const pending = new Map<string, { revision: number; reply: ReplyDelta; bytes: number }>()
  let revision = 0,
    floor = 0,
    legacyFloor = 0,
    bytes = 0
  let start = now(),
    legacyStart = start,
    loss: 'gap' | 'unknown' = 'gap'
  const lifetime = 120000

  function invalidate(reason: typeof loss, at: number) {
    if (reason === 'unknown' || orders.size > 512) {
      orders.clear()
      globalOrder = revision
    }
    sections.clear()
    pending.clear()
    chats.clear()
    bytes = 0
    start = at
    loss = reason
    floor = revision
  }

  function changed(change?: WorkspaceChange) {
    const at = now()
    if (at - start >= lifetime) invalidate('gap', at)
    revision++
    // Old snapshot clients refresh quota and clock fields on the first
    // change after five seconds. View clients track their deadlines separately.
    if (!change || (typeof change === 'object' && 'chatIds' in change) || at - legacyStart >= 5000) {
      legacyFloor = revision
      legacyStart = at
    }
    if (!change) return invalidate('unknown', at)
    if (typeof change === 'string') sections.set(change, revision)
    else if ('chatIds' in change) {
      if (!change.chatIds.length) return invalidate('unknown', at)
      for (const id of change.chatIds) {
        if (!chats.has(id)) bytes += 2 * id.length
        chats.set(id, revision)
        orders.set(id, revision)
      }
    } else {
      const key = change.taskId ? 'task:' + change.taskId : 'text:' + change.id
      const size =
        2 *
        (key.length +
          change.chatId.length +
          change.id.length +
          (change.events?.length ?? 0) +
          (change.text?.length ?? 0) +
          (change.segments?.length ?? 0))
      bytes += size - (pending.get(key)?.bytes ?? 0)
      pending.set(key, { revision, reply: change, bytes: size })
    }
    if (orders.size > 512 || pending.size + chats.size > 512 || bytes > 2 * 1024 * 1024) invalidate('gap', at)
  }

  function scoped(since: number): ScopedChanges | 'gap' | 'unknown' {
    if (!isCount(since) || since > revision) return 'gap'
    if (now() - start >= lifetime) invalidate('gap', now())
    if (since < floor) return loss
    const updates: SectionUpdate[] = [],
      replies: ReplyDelta[] = [],
      chatIds: string[] = []
    for (const [section, at] of sections) {
      if (at <= since) continue
      if (!readSection) return 'unknown'
      updates.push(readSection(section))
    }
    for (const [id, at] of chats) if (at > since) chatIds.push(id)
    for (const entry of pending.values()) if (entry.revision > since) replies.push(entry.reply)
    return { since, revision, replies, sections: updates, chatIds }
  }

  function read(since?: number, includeSections = false): (T & { revision: number }) | UpdateBatch {
    if (since !== undefined && since >= legacyFloor) {
      const batch = scoped(since)
      if (typeof batch !== 'string' && (!batch.sections.length || includeSections === true)) {
        const { replies, sections } = batch
        return sections.length ? { since, revision, replies, sections } : { since, revision, replies }
      }
    }
    return { ...snapshot(), revision }
  }
  return {
    get revision() {
      return revision
    },
    changed,
    read,
    scoped,
    orderRevision: (chatId: string) => orders.get(chatId) ?? globalOrder,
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
export function applyReplyUpdates<T extends WindowData>(
  previous: T,
  { since, revision, replies, sections }: UpdateBatch
): T | null {
  if (sections !== undefined || !Array.isArray(replies)) return null
  if (previous.revision !== since || !isCount(revision) || revision < since) return null
  if (revision === since) return replies.length ? null : previous
  const next = { ...previous, revision }
  for (const reply of replies) {
    if (!isRecord(reply)) return null
    const { chatId, id, text, segments, taskId, events } = reply
    if (typeof chatId !== 'string' || typeof id !== 'string') return null
    if (
      taskId !== undefined &&
      (typeof taskId !== 'string' || typeof events !== 'string' || text !== undefined || segments !== undefined)
    )
      return null
    const side = previous.sideChats.findIndex(chat => chat.chatId === chatId)
    let target: ChatData = next,
      original: ChatData = previous
    if (side >= 0) {
      const before = previous.sideChats[side],
        current = next.sideChats[side]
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
  let active = false,
    queued: (PromiseWithResolvers<T> & { incremental: boolean }) | null = null
  async function run(incremental: boolean): Promise<T> {
    active = true
    try {
      return await update(incremental)
    } finally {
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
