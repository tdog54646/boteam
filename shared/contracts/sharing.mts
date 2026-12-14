import type { NamedEntity } from './common.mts'
import type { BotProfileText } from './bot-profile.mts'
import type { ScheduleInput } from './schedules.mts'

interface AutomationPart extends NamedEntity {
  prompt: string
  results: string
}

export interface SharedSchedule extends AutomationPart {
  rrule: string
  timezone?: string
}

export interface SharedEvent extends AutomationPart {
  source: string
  event: string
  textContains?: string
}

export interface SharedAutomation {
  schedules?: SharedSchedule[]
  eventSuggestions?: SharedEvent[]
  setupNote?: string
}

export interface AutomationChoices {
  schedules: (SharedSchedule & { key: string })[]
  eventSuggestions: (SharedEvent & { key: string })[]
  setupNote: string
}

export interface AutomationSelection extends Partial<AutomationChoices> {
  includeSetupNote?: boolean
}

export interface SharedTool {
  name: string
  url: string
  headerNames: string[]
}

export interface ShareServices {
  tools?: SharedTool[]
  connectors?: { kind: string }[]
}

export interface SkillDocument { path: string, text: string }

export interface SharedSkill { name: string, files: SkillDocument[] }

export type SkillPreview =
  | (SharedSkill & { revision: string, unavailable?: never })
  | { name: string, unavailable: true, revision?: never, files?: never }

export interface ConfigureSharedSchedule extends Pick<ScheduleInput, 'name' | 'prompt' | 'rule' | 'projectId'> {
  id: string
  partId: string
}

export interface BotMascot {
  mascot: string
  color?: string
  outfit?: string
}

export type BotAppearance =
  | ({ png?: never } & BotMascot)
  | { png: string, mascot?: never, color?: never, outfit?: never }

export interface BotTemplate extends ShareServices, SharedAutomation {
  format: 'boteam.bot'
  version: 1
  name: string
  provider: string
  appearance?: BotAppearance
  skills?: SharedSkill[]
  files: Partial<BotProfileText>
  omitted?: string[]
}

export interface BotShareRequest {
  id: string
  revision?: string
  includeSoul?: boolean
  includeMemory?: boolean
  includePicture?: boolean
  pictureRevision?: number
  serviceSelection?: ShareServices
  automationSelection?: AutomationSelection
  selectedSkills?: { name: string, revision: string }[]
  language?: string
}

export interface ShareVersion {
  id: string
  versionId: string
}

export interface ShareLink extends ShareVersion {
  url: string
  packageId: string
}

export type ShareStatus =
  | { signedIn: false, share?: never }
  | { signedIn: true, share: ShareLink | null }

export type SharedSetup =
  | (SharedTool & { id: string, kind: 'tool' })
  | { id: string, name: string, kind: 'connector' }
