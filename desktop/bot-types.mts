import type { PeerMember as RemoteMember } from '../shared/renderer-models.mts'
import type { BotRow } from './rows.mts'
import type { BotGroupMode, BotProfileCommands, BotProfileReplies as PublicReplies } from '../shared/contracts/bot-profile.mts'
export type {
  BotConfig, BotGroupMode, BotProfileText, BotFiles, BotFilePatch, BotPicture, PictureEdit,
  BotAccess, BotConfigPatch, BotGroupInput, PeerMemberRef, BotRef, SuggestionRef,
  BotProfileCommands,
} from '../shared/contracts/bot-profile.mts'
export type { MemoryFact, MemoryFactEdit } from '../shared/contracts/bot-memory.mts'

export interface AvatarColumns {
  avatar: string | null
  avatarRevision: number | null
  avatarColor: string | null
  avatarOutfit: string | null
}

export interface BotHome extends Pick<BotRow, 'id' | 'name' | 'accountId' | 'archived'>, AvatarColumns {
  provider: string | null
  homeFolder: string | null
}

export interface BotProfileRow {
  botId: string
  homeChatId: string | null
  config: string
  patrolSince: number
  tidySince: number
  lastPatrol: number
  lastTidy: number
  memoryCursor: number
  maintenanceError: string
  homeFolder: string | null
  sideMemoryCursor: number
  memoryCheckpoint: string | null
  soulPending: number
  tidyCheckedAt: number
  tidyLastSuccess: number
  tidyFailures: number
  tidyStopped: number
  tidyRetryAt: number
  patrolRuns: string
  tidyRuns: string
}

export type BotWorkspaceKind = 'private' | 'channelGuest' | 'guest' | 'group' | 'channel'

export interface BotPromptOptions {
  memoryInstructions?: string
  allowAutomatic?: boolean
  threadId?: string | null
  taskId?: string
  query?: string
}

export interface ItemClosure {
  itemId: string
  createdAt: number
  title: string
  status: string
  number: number
}

export interface PeerMember extends RemoteMember { joinedAfter?: number }

export interface BotGroupPolicy {
  groupMode(id: string): BotGroupMode | null
  groupRecipients(id: string, recipients: unknown): BotRow[] | null
  isPaused(id: string): boolean
}

export type BotProfileAction = {
  [K in keyof BotProfileCommands]: [method: K, payload: BotProfileCommands[K]]
}[keyof BotProfileCommands]

// Maintenance records are saved by the worker. The window adapter turns a
// successful completion into a public acknowledgement.
export interface BotProfileReplies extends Omit<PublicReplies, 'botRunPatrol' | 'botRunTidy'> {
  botRunPatrol: void
  botRunTidy: void
}
