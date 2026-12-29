import { isRecord } from './guards.mts'
import type { Chat, WorkspaceSnapshot } from './renderer-models.mts'

type ChatFlags = Pick<Chat, 'id' | 'pinned' | 'unread'>
export type SectionData = Pick<WorkspaceSnapshot, 'chats' | 'groupReviews' | 'notifications' | 'taskAwake' |
  'composerSettings' | 'agentUpdates' | 'agentVersions' | 'pluginRevision'>
export type SectionUpdate =
  | { section: 'plugins'; pluginRevision: number }
  | { section: 'chatFlags'; chats: ChatFlags[]; unreadReviews: string[] }
  | { section: 'taskAwake'; taskAwake: SectionData['taskAwake'] }
  | { section: 'notifications'; notifications: SectionData['notifications'] }
  | { section: 'composerSettings'; composerSettings: SectionData['composerSettings'] }
  | ({ section: 'installations' } & Pick<SectionData, 'agentUpdates' | 'agentVersions'>)
export type WorkspaceSection = SectionUpdate['section']

// Chat flags and assignment badges change together in a SQLite trigger.
// A section contains only the active flags. An omitted flag has been cleared.
function applyFlags(next: SectionData, { chats, unreadReviews }: Extract<SectionUpdate, { section: 'chatFlags' }>) {
  if (!Array.isArray(chats) || !Array.isArray(unreadReviews)) return false
  const flags = new Map<string, ChatFlags>(), unread = new Set(unreadReviews)
  if (unread.size !== unreadReviews.length) return false
  for (const row of chats) {
    if (!row || typeof row.id !== 'string' || flags.has(row.id) ||
        typeof row.pinned !== 'boolean' || typeof row.unread !== 'boolean') return false
    flags.set(row.id, row)
  }
  const before = next.chats, reviews = next.groupReviews
  for (const [index, chat] of before.entries()) {
    const value = flags.get(chat.id)
    const pinned = value?.pinned ?? false, mark = value?.unread ?? false
    flags.delete(chat.id)
    if (chat.pinned === pinned && chat.unread === mark) continue
    if (next.chats === before) next.chats = before.slice()
    next.chats[index] = { ...chat, pinned, unread: mark }
  }
  for (const [index, review] of reviews.entries()) {
    const mark = Number(unread.delete(review.reviewTaskId))
    if (review.unread === mark) continue
    if (next.groupReviews === reviews) next.groupReviews = reviews.slice()
    next.groupReviews[index] = { ...review, unread: mark }
  }
  return !flags.size && !unread.size
}

const nullableString = (value: unknown) => value === null || typeof value === 'string'

// Only write explicitly supported projections to the new, unpublished state.
// A mismatch anywhere discards the entire batch, including its reply deltas.
export function applySections(next: SectionData, sections: SectionUpdate[]) {
  if (!Array.isArray(sections)) return false
  const seen = new Set<WorkspaceSection>()
  for (const patch of sections) {
    if (!patch || seen.has(patch.section)) return false
    seen.add(patch.section)
    switch (patch.section) {
      case 'plugins':
        if (!Number.isSafeInteger(patch.pluginRevision) || patch.pluginRevision < (next.pluginRevision ?? 0)) return false
        next.pluginRevision = patch.pluginRevision
        break
      case 'chatFlags':
        if (!applyFlags(next, patch)) return false
        break
      case 'taskAwake':
        if (!patch.taskAwake || typeof patch.taskAwake.enabled !== 'boolean' ||
            !['idle', 'battery', 'active', 'error'].includes(patch.taskAwake.state)) return false
        next.taskAwake = patch.taskAwake
        break
      case 'notifications':
        if (!isRecord(patch.notifications) ||
            (patch.notifications.question !== undefined && typeof patch.notifications.question !== 'boolean') ||
            !['completed', 'failed', 'schedule', 'approval'].every(key => typeof patch.notifications[key] === 'boolean')) return false
        next.notifications = patch.notifications
        break
      case 'composerSettings':
        if (!Array.isArray(patch.composerSettings) || !patch.composerSettings.every(row =>
          row && typeof row.chatId === 'string' && typeof row.botId === 'string' && typeof row.planMode === 'boolean' &&
          nullableString(row.permission) && nullableString(row.model) && nullableString(row.effort))) return false
        next.composerSettings = patch.composerSettings
        break
      case 'installations':
        if (!isRecord(patch.agentVersions) || !isRecord(patch.agentUpdates) ||
          !Object.values(patch.agentVersions).every(row => row && typeof row.checking === 'boolean' &&
            nullableString(row.installed) && nullableString(row.latest) && (row.available === null || typeof row.available === 'boolean')) ||
          !Object.values(patch.agentUpdates).every(row => row && typeof row.id === 'string' &&
            ['running', 'success', 'failed'].includes(row.status) && nullableString(row.error) &&
            (row.code === null || Number.isSafeInteger(row.code)))) return false
        next.agentVersions = patch.agentVersions
        next.agentUpdates = patch.agentUpdates
        break
      default: return false
    }
  }
  return true
}
