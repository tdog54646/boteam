import type { Task } from './renderer-models.mts'

export type UsageRow = Pick<Task, 'inherited' | 'accountId' | 'totalTokens' | 'startedAt' | 'status' | 'createdAt'>
export type TokenUsage = Map<string, { today: number; week: number; month: number }>

export function usageWindow(now: Date) {
  const year = now.getFullYear(),
    month = now.getMonth(),
    day = now.getDate()
  const today = +new Date(year, month, day)
  const tomorrow = +new Date(year, month, day + 1)
  const week = +new Date(year, month, day - 6)
  const monthStart = +new Date(year, month, 1)
  return { today, tomorrow, week, monthStart, earliest: Math.min(week, monthStart) }
}

export function accountTokenUsage(tasks: UsageRow[], now = new Date()) {
  const { today, tomorrow, week, monthStart, earliest } = usageWindow(now)
  const byAccount: TokenUsage = new Map()
  for (const task of tasks) {
    if (task.inherited || !task.accountId || task.totalTokens == null || !(task.totalTokens > 0)) continue
    // Match profile activity: legacy completed turns can predate startedAt.
    if (!task.startedAt && task.status !== 'done' && task.status !== 'failed') continue
    const date = Date.parse(task.startedAt ?? task.createdAt)
    if (!(date >= earliest && date < tomorrow)) continue
    let totals = byAccount.get(task.accountId)
    if (!totals) {
      totals = { today: 0, week: 0, month: 0 }
      byAccount.set(task.accountId, totals)
    }
    if (date >= today) totals.today += task.totalTokens
    if (date >= week) totals.week += task.totalTokens
    if (date >= monthStart) totals.month += task.totalTokens
  }
  return byAccount
}
