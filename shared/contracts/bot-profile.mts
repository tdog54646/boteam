import type { FieldsOf } from './common.mts'
import type { SetItemInput, SetItemReply, BotItem } from './bot-items.mts'
import type { MemoryFactEdit, MemoryFacts, MemoryExcerpt, PendingMemory, MemoryHistoryRow } from './bot-memory.mts'

export type BotGroupMode = ({kind: 'bot', botId: string} | {kind: 'mentions' | 'all'}) & {
  proactiveDelegation?: boolean
  autoRelay?: boolean
  allMentions?: boolean
  workerConcurrency?: number
}
export type BotConfig = {
  paused: boolean
  proactiveDelegation?: boolean
  publicRole?: string
  workerConcurrency?: number
  codeWork?: 'workers' | 'self'
  questions?: 'needs-you' | 'chat'
  lookAround: {
    on: boolean
    weekdaysOnly: boolean
    every: 'every-4h' | 'every-2h' | 'twice-daily' | 'mornings'
    focus: string
  }
  tidyUp: {on: boolean, every: 'night' | 'week', autoLearn: boolean}
  itemsStale: 3 | 5 | 7 | 14 | 'never'
  notifications: {muted: boolean, approval: boolean, completed: boolean, failed: boolean}
  access: {mode: 'owner' | 'channel' | 'allowlist', members: {channel: string, sender: string}[]}
  connectors: string[]
  autoLearnAfter?: {at: string, seq: number}
}

export type AvatarAgent = 'codex' | 'grok'
export interface AvatarRequest { requestId: string, agent: AvatarAgent, description: string }

export interface BotProfileText {
  soul: string
  memory: string
}

export interface SoulFile {
  soul: string
  revision: string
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

export type BotAccess = BotConfig['access']

export type BotConfigPatch = {
  id: string
  lookAround?: Partial<BotConfig['lookAround']>
  tidyUp?: Partial<BotConfig['tidyUp']>
  notifications?: Partial<BotConfig['notifications']>
} & Partial<Pick<BotConfig, 'paused' | 'proactiveDelegation' | 'workerConcurrency' | 'codeWork' | 'questions' | 'publicRole' | 'itemsStale' | 'access' | 'connectors'>>

export interface BotGroupInput { members: string[], name: string, replyMode?: BotGroupMode }

export type PeerMemberRef = { hostId: string, botId: string }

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

export interface BotProfileReplies {
  botHome: string
  botSideChat: string
  botFiles: BotFiles
  botReadPicture: string
  botSetPicture: string
  botSaveFiles: BotFiles
  botMemoryFacts: MemoryFacts
  botEditMemoryFact: MemoryFacts
  botQuickAddMemory: BotFiles
  botPreviewSoul: FieldsOf<SoulFile>
  botMemoryEvidence: MemoryExcerpt[]
  botMemorySuggestions: PendingMemory[]
  botDecideMemory: PendingMemory[]
  botConfigure: BotConfig
  botSetUnread: void
  botCreateGroup: string
  botSetGroupReply: void
  botRunPatrol: {ok: boolean}
  botRunTidy: {ok: boolean}
  botTidyHistory: MemoryHistoryRow[]
  botUndoTidy: void
  botStartSuggestion: { chatId: string, ask: string }
  botDismissSuggestion: void
  botSuggestionsSeen: void
  botSetItem: SetItemReply
  botItemDetail: BotItem
}
