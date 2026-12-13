import type { ScheduleInput } from '../shared/chat-commands.mts'
import type { AutomationSelection, SharedAutomation } from '../shared/renderer-models.mts'
import type { BotProfileText } from './bot-types.mts'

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

export interface CloudOptions {
  env?: NodeJS.ProcessEnv
  fetcher?: typeof fetch
}
export interface ShareDownload {
  packageId: string
  versionId: string
  compressedBytes: number
  archiveSha256: string
  packageDigest: string
}
