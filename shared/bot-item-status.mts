// "open" is a legacy status. Keep it readable while offering the current states on new edits.
export const itemStatuses = ['open','planned','working','waiting','needs_you','done','canceled'] as const
export type ItemStatus = typeof itemStatuses[number]

export function isItemStatus(value: unknown): value is ItemStatus {
  return itemStatuses.some(status => status === value)
}

export function isItemClosed(status: ItemStatus) {
  return status === 'done' || status === 'canceled'
}
