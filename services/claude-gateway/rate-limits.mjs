// Shared by the official CLI desktop adapter and the standalone gateway.
export function quotaWindow(minutes, remainingPercent, resetMs) {
  if (
    !Number.isSafeInteger(minutes) ||
    minutes <= 0 ||
    !Number.isFinite(remainingPercent) ||
    remainingPercent < 0 ||
    remainingPercent > 100
  )
    return
  return {
    minutes,
    remainingPercent,
    ...(Number.isSafeInteger(resetMs) &&
      resetMs > 0 &&
      resetMs <= 8.64e15 && { resetsAt: resetMs }),
  }
}

export function rateLimits(report, model) {
  const limits = report?.rate_limits
  if (report?.rate_limits_available !== true || !limits) return
  const window = (entry, minutes) =>
    entry &&
    Number.isFinite(entry.utilization) &&
    quotaWindow(minutes, 100 - entry.utilization,
      typeof entry.resets_at === 'string' ? Date.parse(entry.resets_at) : undefined)
  const words = String(model || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
  const family = ['opus', 'sonnet'].find((name) => words.includes(name))
  const entry = Array.isArray(limits.model_scoped) && limits.model_scoped.find(
    (row) =>
      typeof row?.display_name === 'string' &&
      row.display_name.trim() &&
      row.display_name
        .toLowerCase()
        .trim()
        .split(/[^a-z0-9]+/)
        .every((name) => words.includes(name)),
  )
  const specific = window(entry, 10080) || window(limits['seven_day_' + family], 10080)
  const short = window(limits.five_hour, 300)
  const windows = [
    short && specific ? { ...short, shared: true } : short,
    specific || window(limits.seven_day, 10080),
  ].filter(Boolean)
  if (windows.length)
    return { windows, ...(specific ? { scope: 'model', model } : { scope: 'account' }) }
}
