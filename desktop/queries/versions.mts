import { automaticResumeUntil, sidebarLimitUntil, openSuggestionAge, itemStaleAt } from '../../shared/workspace-deadlines.mts'
import { isCount, isRecord } from '../../shared/guards.mts'
import type { ViewRequest, ViewReset, ViewSummary, ViewVersion } from '../../shared/contracts/workspace-views.mts'
import { validDraftChatIds, validId } from '../../shared/view-guards.mts'
import { invalidQuery } from './history.mts'

export function validateRequest({ chatId, draftChatIds, since, requestId = 0, generation = 0, reason }: ViewRequest) {
  if (
    (chatId !== null && !validId(chatId)) ||
    !isCount(generation) ||
    !isCount(requestId) ||
    (reason !== undefined && !['initial', 'manual', 'selection', 'merge', 'clock', 'resume'].includes(reason)) ||
    (draftChatIds !== undefined && !validDraftChatIds(draftChatIds)) ||
    (since !== undefined &&
      (!isRecord(since) ||
        !validId(since.epoch) ||
        !isCount(since.revision) ||
        !isCount(since.generation) ||
        (since.chatId !== null && !validId(since.chatId))))
  )
    return invalidQuery()
}

export function nextDeadline({ directory, activity }: Pick<ViewSummary, 'directory' | 'activity'>, now = Date.now()) {
  let time = new Date(now).setHours(24, 0, 0, 0)
  function consider(value?: number | null) {
    if (value != null && value > now && value < time) time = value
  }
  for (const { usageLimit } of activity.tasks) {
    consider(usageLimit?.resetsAt)
    if (usageLimit?.automatic && usageLimit.resetsAt) {
      consider(sidebarLimitUntil(usageLimit.resetsAt, true))
      consider(automaticResumeUntil(usageLimit.resetsAt))
    }
  }
  for (const quota of directory.quotas) for (const window of quota.windows) consider(window.resetsAt)
  for (const channel of directory.channels) for (const sender of channel.pending) consider(sender.expiresAt)
  for (const account of directory.accounts) {
    consider(account.subscription?.expiresAt)
    consider(account.nativeLogin?.expiresAt)
  }
  for (const bot of directory.bots) for (const row of bot.suggestions) consider(row.createdAt + openSuggestionAge + 1)
  for (const bot of directory.bots)
    for (const item of bot.items ?? []) {
      consider(item.snoozedUntil)
      if (!item.stale) consider(itemStaleAt(item, bot.itemsStale))
    }
  return time
}

export function interest(result: ViewReset | ViewSummary, previous?: Interest): Interest {
  const ids =
    result.kind === 'reset'
      ? new Set([...(result.page?.messages ?? []), ...result.activity.live.messages].map(m => m.id))
      : previous!.ids
  return {
    ids,
    version: result.version,
    refreshAt: result.refreshAt,
    previews: new Map(result.activity.previews.map(p => [p.id, p])),
    sides: new Set(result.sideChats.map(side => side.chatId)),
  }
}

interface Interest {
  ids: Set<string>
  sides: Set<string>
  version: ViewVersion
  refreshAt: number
  previews: Map<string, ViewReset['activity']['previews'][number]>
}
