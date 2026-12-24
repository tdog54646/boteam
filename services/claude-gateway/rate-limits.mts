export interface QuotaWindow {
  minutes: number
  remainingPercent: number
  resetsAt?: number
  shared?: boolean
  group?: string
  modelFamily?: string
}
export interface QuotaReport {
  windows: QuotaWindow[]
  scope: 'account' | 'model'
  model?: string
}
interface RateLimitEntry {
  display_name?: string
  utilization: number
  resets_at?: string
}
export interface RateLimitResponse {
  rate_limits_available?: boolean
  rate_limits?: {
    five_hour?: RateLimitEntry
    seven_day?: RateLimitEntry
    seven_day_opus?: RateLimitEntry
    seven_day_sonnet?: RateLimitEntry
    seven_day_fable?: RateLimitEntry
    fable_weekly?: RateLimitEntry
    fable_seven_day?: RateLimitEntry
    model_scoped?: RateLimitEntry[]
  }
}

// Shared by the official CLI desktop adapter and the standalone gateway.
export function quotaWindow(minutes: unknown, remainingPercent: unknown, resetMs?: unknown): QuotaWindow | undefined {
  if (
    typeof minutes !== 'number' || !Number.isSafeInteger(minutes) ||
    minutes <= 0 ||
    typeof remainingPercent !== 'number' || !Number.isFinite(remainingPercent) ||
    remainingPercent < 0 ||
    remainingPercent > 100
  )
    return
  return {
    minutes,
    remainingPercent,
    ...(typeof resetMs === 'number' && Number.isSafeInteger(resetMs) &&
      resetMs > 0 &&
      resetMs <= 8.64e15 && { resetsAt: resetMs }),
  }
}

export function rateLimits(report: RateLimitResponse | null | undefined, model?: string): QuotaReport | undefined {
  const limits = report?.rate_limits
  if (report?.rate_limits_available !== true || !limits) return
  const window = (entry: RateLimitEntry | undefined, minutes: number) =>
    entry && Number.isFinite(entry.utilization) ?
    quotaWindow(minutes, 100 - entry.utilization,
      typeof entry.resets_at === 'string' ? Date.parse(entry.resets_at) : undefined) : undefined
  const words = String(model || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
  const family = (['opus', 'sonnet'] as const).find((name) => words.includes(name))
  const entry = Array.isArray(limits.model_scoped) ? limits.model_scoped.find(
    (row) =>
      typeof row?.display_name === 'string' &&
      row.display_name.trim() &&
      row.display_name
        .toLowerCase()
        .trim()
        .split(/[^a-z0-9]+/)
        .every((name) => words.includes(name)),
  ) : undefined
  const fable = words.some(w => /^fable\d*$/.test(w)) &&
    (window(limits.fable_weekly,10080) || window(limits.fable_seven_day,10080) || window(limits.seven_day_fable,10080))
  const specific = window(entry, 10080) || fable || window(family ? limits[`seven_day_${family}`] : undefined, 10080)
  const short = window(limits.five_hour, 300)
  const windows = [
    short && specific ? { ...short, shared: true } : short,
    specific || window(limits.seven_day, 10080),
  ].filter(w => w !== undefined)
  if (windows.length)
    return { windows, ...(specific ? { scope: 'model', model } : { scope: 'account' }) }
  return undefined
}
