import { isRecord, isSafeInteger, storedJson } from './guards.mts'

export type ScheduleRule =
  | {frequency: 'once'; at: number}
  | {frequency: 'hourly'; minute: number}
  | {frequency: 'daily'; time: string}
  | {frequency: 'weekly'; time: string; days: number[]}
  | {frequency: 'monthly'; time: string; day: number}
  | {frequency: 'yearly'; time: string; month: number; day: number}

export function hourlyMinute(minute: unknown) {
  if (!isSafeInteger(minute) || minute < 0 || minute > 59)
    throw new Error('每小时的运行分钟必须在 0 到 59 之间。')
  return minute
}

// New jobs need a future timestamp. Saved one-time jobs also include past runs.
export function scheduleRule(input: unknown, now = -Infinity): ScheduleRule {
  if (!isRecord(input)) throw new Error('请选择运行频率。')
  const {frequency} = input
  if (frequency === 'once') {
    if (!isSafeInteger(input.at) || !Number.isFinite(new Date(input.at).getTime()) || input.at <= now)
      throw new Error('请选择未来的运行时间。')
    return { frequency, at: input.at }
  }
  if (frequency === 'hourly') {
    return { frequency, minute: hourlyMinute(input.minute) }
  }
  if (frequency !== 'daily' && frequency !== 'weekly' && frequency !== 'monthly' && frequency !== 'yearly') throw new Error('请选择运行频率。')
  if (typeof input.time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.time))
    throw new Error('请选择有效的运行时间。')
  if (frequency === 'daily') return { frequency, time: input.time }
  if (frequency === 'monthly' || frequency === 'yearly') {
    if (!isSafeInteger(input.day) || input.day < 1 || input.day > 31) throw new Error('请选择有效的运行日期。')
    if (frequency === 'monthly') return { frequency, time: input.time, day: input.day }
    if (!isSafeInteger(input.month) || input.month < 1 || input.month > 12 ||
        input.day > new Date(2000, input.month, 0).getDate()) throw new Error('请选择有效的月份和日期。')
    return { frequency, time: input.time, month: input.month, day: input.day }
  }
  const days = input.days
  if (!Array.isArray(days) || !days.length || !days.every((day): day is number => isSafeInteger(day) && day >= 0 && day <= 6))
    throw new Error('请至少选择一个每周运行日期。')
  return { frequency, time: input.time, days: [...new Set(days)].sort((a, b) => a - b) }
}

export function storedScheduleRule(text: string): ScheduleRule | null {
  try { return scheduleRule(storedJson(text)) } catch { return null }
}
