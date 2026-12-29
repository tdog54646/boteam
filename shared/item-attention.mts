import type { BotItem } from './renderer-models.mts'

export function itemAttention(item: BotItem, now: number) {
  const status = item.storedStatus ?? item.status
  if ((item.snoozedUntil ?? 0) > now || status === 'canceled') return
  if (status === 'needs_you') return 'item'
  const delivery = item.delivery
  // Other owners can still owe sign-off after this item was accepted.
  const review = status === 'done' ? delivery?.needsReview :
    delivery?.workComplete && !delivery.complete && item.commitments?.some(c => c.reviewer === 'user')
  return review ? 'review' : undefined
}
