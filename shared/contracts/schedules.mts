import type { ScheduleRule } from '../schedule-rule.mts'
import type { NamedEntity } from './common.mts'
export type { ScheduleRule }

export type ScheduleInput = {
  id?: string
  revision?: number
  name: string
  prompt: string
  botId: string
  projectId?: string | null
  rule: ScheduleRule
}

export interface ScheduleRun {
  id: string
  startedAt: number
  source: string
  status: string
  error: string
  chatId: string | null
}

export interface Schedule extends NamedEntity {
  botId: string
  projectId: string | null
  prompt: string
  rule: ScheduleRule | null
  enabled: boolean
  busy: boolean
  nextRunAt: number | null
  revision: number
  runs: ScheduleRun[]
}
