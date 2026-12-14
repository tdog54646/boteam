import { isItemClosed } from './bot-item-status.mts'
import type { ItemRecord } from './contracts/bot-items.mts'
import type { BotConfig } from './contracts/bot-profile.mts'

const day = 86_400_000
export const openSuggestionAge = 3 * day

// The store includes the exact last millisecond. The wakeup is the first
// instant at which the previous projection can no longer be used.
export const automaticResumeUntil = (reset: number) => reset + day + 1
export const sidebarLimitUntil = (reset: number, automatic: boolean) => reset + (automatic ? 600_000 : 0)

export function itemStaleAt(item: Pick<ItemRecord, 'status' | 'updatedAt' | 'snoozedUntil'>, days: BotConfig['itemsStale']) {
  if (days === 'never' || isItemClosed(item.status)) return null
  return Math.max(item.updatedAt, item.snoozedUntil ?? 0) + days * day * (item.status === 'planned' ? 3 : 1)
}
