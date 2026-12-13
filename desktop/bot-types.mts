import type { PeerMember as RemoteMember } from '../shared/renderer-models.mts'
import type { SetItemInput, SetItemReply } from './bot-item-types.mts'
import type { BotRow } from './rows.mts'
import type { BotConfig, BotGroupMode } from './bot-config.mts'
export type { BotConfig, BotGroupMode }

export interface BotProfileText {
  soul: string
  memory: string
}

export interface BotFiles extends BotProfileText {
  homePath: string
  revision: string
}

export type BotFilePatch = Partial<BotProfileText> & Pick<BotFiles, 'revision'>

export interface BotPicture {
  avatar: string
  revision: number
  color?: string | null
  outfit?: string | null
}

export interface PictureEdit extends Partial<BotPicture> {
  id: string
  expected: string
  png?: string
}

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

export type BotAccess = BotConfig['access']

export type BotConfigPatch = {
  id: string
  lookAround?: Partial<BotConfig['lookAround']>
  tidyUp?: Partial<BotConfig['tidyUp']>
  notifications?: Partial<BotConfig['notifications']>
} & Partial<Pick<BotConfig, 'paused' | 'itemsStale' | 'access' | 'connectors'>>

export type BotWorkspaceKind = 'private' | 'channelGuest' | 'guest' | 'group' | 'channel'
export interface BotGroupInput { members: string[], name: string, replyMode?: BotGroupMode }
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

export type PeerMemberRef = Pick<PeerMember, 'hostId' | 'botId'>
export interface PeerMember extends RemoteMember { joinedAfter?: number }

export interface MemoryFactEdit {
  line: number
  fact: string
  text: string | null
  revision: string
}

export interface MemoryFact {
  line: number
  text: string
  date: string | null
  source: string | null
  automatic: boolean
  protected?: boolean
}

export interface BotRef { id: string }
export interface SuggestionRef extends BotRef { suggestionId: string }
export interface BotProfileCommands {
  botHome: BotRef
  botSideChat: BotRef
  botFiles: BotRef
  botReadPicture: BotRef & { avatar: string }
  botSetPicture: PictureEdit
  botSaveFiles: BotRef & BotFilePatch
  botMemoryFacts: BotRef
  botEditMemoryFact: BotRef & MemoryFactEdit
  botQuickAddMemory: BotRef & { fact: string, revision: string }
  botPreviewSoul: BotRef
  botMemoryEvidence: BotRef & { runId?: string, suggestionId?: string }
  botMemorySuggestions: BotRef
  botDecideMemory: SuggestionRef & { accept: boolean }
  botConfigure: BotConfigPatch
  botSetUnread: BotRef & { unread: boolean }
  botCreateGroup: BotGroupInput & { remoteBots?: PeerMemberRef[] }
  botSetGroupReply: BotRef & { replyMode: BotGroupMode }
  botRunPatrol: BotRef
  botRunTidy: BotRef & { recheck?: boolean }
  botTidyHistory: BotRef
  botUndoTidy: BotRef & { runId: string }
  botStartSuggestion: SuggestionRef
  botDismissSuggestion: SuggestionRef
  botSuggestionsSeen: BotRef & { through: number }
  botSetItem: SetItemInput
  botItemDetail: BotRef & { itemId: string | number }
}

export type BotProfileAction = {
  [K in keyof BotProfileCommands]: [method: K, payload: BotProfileCommands[K]]
}[keyof BotProfileCommands]

type MemoryTidy = import('./bot-memory-tidy.mts').BotMemoryTidy
type BotItem = import('./bot-item-types.mts').BotItem
type Facts = ReturnType<typeof import('./bot-memory-facts.mts').memoryFacts>

export interface BotProfileReplies {
  botHome: string
  botSideChat: string
  botFiles: BotFiles
  botReadPicture: string
  botSetPicture: string
  botSaveFiles: BotFiles
  botMemoryFacts: Facts
  botEditMemoryFact: Facts
  botQuickAddMemory: BotFiles
  botPreviewSoul: { soul: string, revision: string }
  botMemoryEvidence: ReturnType<MemoryTidy['evidence']>
  botMemorySuggestions: ReturnType<MemoryTidy['pending']>
  botDecideMemory: ReturnType<MemoryTidy['pending']>
  botConfigure: BotConfig
  botSetUnread: void
  botCreateGroup: string
  botSetGroupReply: void
  botRunPatrol: Awaited<ReturnType<import('./bot-maintenance.mts').BotMaintenance['run']>>
  botRunTidy: Awaited<ReturnType<import('./bot-maintenance.mts').BotMaintenance['run']>>
  botTidyHistory: ReturnType<MemoryTidy['history']>
  botUndoTidy: void
  botStartSuggestion: { chatId: string, ask: string }
  botDismissSuggestion: void
  botSuggestionsSeen: void
  botSetItem: SetItemReply
  botItemDetail: BotItem
}
