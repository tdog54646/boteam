import { randomUUID } from 'node:crypto'
import { sameVersion } from '../../shared/view-guards.mts'
import { interest, nextDeadline, validateRequest } from './versions.mts'
import type {
  HistoryRequest,
  HistoryResult,
  ViewRequest,
  ViewReset,
  ViewSummary,
  ViewResult,
} from '../../shared/contracts/workspace-views.mts'
import type { ScopedChanges, WorkspaceData } from '../../shared/workspace-updates.mts'
import type { ListingScope } from '../database.mts'
import type { AgentUpdates } from '../agent-updates.mts'
import { createPanelQueries, type PanelSource } from './panels.mts'
import { delegationFacts } from './delegations.mts'
import { activity, activityKeys, draftReceipts, receiptKeys } from './activity.mts'
import { pageKeys, type PageKeys } from './history.mts'

interface Source extends PanelSource {
  project: (scope: ListingScope) => WorkspaceData
  updates: Pick<AgentUpdates, 'snapshot' | 'versionSnapshot'>
  revision: () => number
  scoped?(since: number): ScopedChanges | 'gap' | 'unknown'
}
function history(
  { chatId, before, after, scope, answered, related }: PageKeys,
  data: Pick<WorkspaceData, 'messages' | 'tasks'>
) {
  const linked = new Set(related)
  const rows = new Set(scope.messages),
    jobs = new Set(scope.tasks)
  return {
    chatId,
    before,
    after,
    answered,
    related: data.messages.filter(m => m.chatId === chatId && linked.has(m.id)),
    messages: data.messages.filter(m => m.chatId === chatId && rows.has(m.id)),
    tasks: data.tasks.filter(t => t.chatId === chatId && (rows.has(t.messageId) || jobs.has(t.id))),
  }
}

export function createViewQueries(source: Source) {
  const { db, project, updates, revision } = source
  const epoch = randomUUID()
  const historyEpoch = (chatId: string) => epoch + '/timeline-v1/' + (source.orderRevision?.(chatId) ?? 0)

  // Only a version previously issued to this exact window and interest can
  // advance it. Do not keep message objects or a full snapshot per window.
  const windows = new WeakMap<object, ReturnType<typeof interest>>()
  function readViews(context: object, request: ViewRequest): ViewResult {
    validateRequest(request)
    const { chatId, draftChatIds = [], since, requestId = 0, generation = 0 } = request
    const version = { epoch, revision: revision(), chatId, generation }
    const envelope = { schema: 1 as const, requestId, version }
    const previous = windows.get(context)
    let reason: ViewReset['reason'] = request.reason ?? (previous ? 'manual' : 'initial')
    let summary = false
    if (since) {
      if (
        !previous ||
        draftChatIds.length ||
        !sameVersion(previous.version, since) ||
        chatId !== since.chatId ||
        generation !== since.generation
      )
        reason = 'selection'
      else if (Date.now() >= previous.refreshAt) reason = 'clock'
      else {
        const changes = source.scoped?.(since.revision) ?? 'gap'
        if (typeof changes === 'string') reason = changes
        else if (changes.chatIds.length) {
          reason = 'structure'
          summary = !changes.chatIds.includes(chatId ?? '') && !changes.replies.some(r => r.chatId === chatId)
        } else {
          const { sections } = changes
          const replies = changes.replies.filter(r => r.chatId === chatId && previous.ids.has(r.id))
          const invalidateHistory = changes.replies.some(r => r.chatId === chatId && !previous.ids.has(r.id))
          const invalidateSide = changes.replies.some(r => previous.sides.has(r.chatId))
          let changed = false
          for (const reply of changes.replies) {
            const old = previous.previews.get(reply.id)
            if (old?.chatId === reply.chatId && reply.text !== undefined) {
              const text = reply.text.slice(0, 180).replace(/\s+/gu, ' ').trim()
              if (old.text !== text) {
                previous.previews.set(old.id, { ...old, text })
                changed = true
              }
            }
          }
          windows.set(context, { ...previous, version })
          return {
            ...envelope,
            kind: 'delta',
            since,
            replies,
            sections,
            ...(changed && { previews: [...previous.previews.values()] }),
            ...(invalidateHistory && { invalidateHistory }),
            ...(invalidateSide && { invalidateSide }),
          }
        }
      }
    }

    const selection = !summary && chatId && pageKeys(db, historyEpoch(chatId), chatId, { kind: 'latest' })
    const keys = selection && typeof selection === 'object' ? selection : null
    const active = activityKeys(db, keys?.chatId ?? null)
    const data = project({
      messages: [
        ...new Set([
          ...(keys?.scope.messages ?? []),
          ...(keys?.related ?? []),
          ...active.messages,
          ...active.agentReplies,
          ...receiptKeys(db, draftChatIds),
        ]),
      ],
      tasks: [...new Set([...(keys?.scope.tasks ?? []), ...active.tasks])],
    })
    const { messages, tasks, sideChats, ...directory } = data
    const parent = sideChats.length && directory.chats.find(chat => chat.id === chatId)
    const headers = parent
      ? sideChats
          .filter(
            side =>
              side.parentId === chatId &&
              (parent.actorId === side.botId
                ? parent.accountId === side.accountId
                : parent.members.includes(side.botId) &&
                  directory.bots.some(bot => bot.id === side.botId && bot.accountId === side.accountId))
          )
          .map(side => ({ ...side, messages: [], tasks: [] }))
      : []
    const current = activity(db, data, active, keys?.chatId ?? null)
    const shared = {
      ...envelope,
      directory: { ...directory, agentUpdates: updates.snapshot(), agentVersions: updates.versionSnapshot() },
      sideChats: headers,
      delegations: delegationFacts(db, directory),
    }
    const refreshAt = nextDeadline({ directory: shared.directory, activity: current })
    const page = keys ? history(keys, data) : null
    // Keep off-page interactions alive. A live task or long streaming body
    // already included in the current page should cross IPC only once.
    if (page && current.live.tasks.length) {
      const rows = new Set(page.messages.map(m => m.id))
      const tasks = new Set(page.tasks.map(t => t.id))
      current.live.messages = current.live.messages.filter(m => !rows.has(m.id))
      current.live.tasks = current.live.tasks.filter(t => !tasks.has(t.id))
    }
    const result: ViewReset | ViewSummary =
      summary && since
        ? {
            ...shared,
            kind: 'summary',
            since,
            refreshAt,
            activity: { tasks: current.tasks, sideRequests: current.sideRequests, usage: current.usage, previews: current.previews },
          }
        : {
            ...shared,
            kind: 'reset',
            reason,
            refreshAt,
            activity: current,
            page,
            receipts: draftReceipts(messages, draftChatIds),
          }
    windows.set(context, interest(result, previous))
    return result
  }

  function readHistory({ chatId, anchor }: HistoryRequest): HistoryResult {
    const keys = pageKeys(db, historyEpoch(chatId), chatId, anchor)
    if (typeof keys === 'string') return { kind: keys }
    return {
      kind: 'page',
      page: history(keys, source.turns({ ...keys.scope, messages: [...keys.scope.messages, ...keys.related] })),
    }
  }

  return { readViews, readHistory, ...createPanelQueries(source, epoch, historyEpoch) }
}
