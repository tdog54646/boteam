export interface OwnerMessage {
  text: string
  inputMeta?: string | null
}

export interface MemoryEntry extends OwnerMessage {
  id: string
  seq: number
  chatId: string
  createdAt: string
  proposalOnly: number
  reply: string | null
}

export interface MemoryCheckpoint { at: string, seq: number }
export interface MemoryContext { topics: { name: string, text: string }[], archive: string }
export interface MemoryReference { ref: string, text: string }
export interface MemorySource {
  ref: string
  chat: string
  owner: string
  reply?: string
  proposalOnly?: boolean
}

export interface ReviewFact {
  ref: string
  line: string
  index: number
  key: string
  date?: string
  fixed: boolean
  hidden: boolean
}

export type AutomaticDates = ReadonlyMap<string, { line: string, date?: string }>

export interface MemoryRequest {
  instructions: string
  transcript: string
  prompt: string
}

export interface ExtractionInput {
  candidates: MemoryReference[]
  prior: MemoryReference[]
  turns: MemorySource[]
  context?: MemoryContext
  sources: Map<string, MemoryEntry>
  known: Set<string>
  addOnly?: boolean
  datedCorrections?: {
    facts: (ReviewFact & { text: string })[]
    limit: number
    supports(fact: ReviewFact, text: string, entries: MemoryEntry[]): boolean
  }
}

export interface SkippedOperation { index: number, op: string, reason: string }
export interface MemoryReplacement { before: string, after: string, originalLine?: string }
export interface MemorySuggestion { text: string, messageIds: string[] }
export interface MemoryEvidence extends MemorySuggestion { kind: string }
export interface ExtractionResult {
  memory: string
  automatic: string[]
  learned: string[]
  replaced: MemoryReplacement[]
  evidence: MemoryEvidence[]
  suggestions: MemorySuggestion[]
  skipped: SkippedOperation[]
}

export type MemoryCopies = Record<string, string[]>

export interface OrganizedMemory {
  memory: string
  copies: MemoryCopies
  merged: number
  mergedFacts: { kept: string, archived: string[] }[]
  replaced: MemoryReplacement[]
  retired: { line: string, reason: string }[]
  skipped: SkippedOperation[]
  filed: { topic: string, count: number }[]
}

// All fields originate in an untrusted model response. Validate each operation
// against the current snapshot before consuming its references.
export interface MemoryOperation {
  op?: string
  ref?: string
  refs?: unknown
  kind?: string
  text?: unknown
  replaces?: unknown
  fallback?: unknown
  line?: unknown
  by?: unknown
  reason?: string
  range?: unknown
  lines?: unknown
  keep?: unknown
  topic?: unknown
}

export type MemoryChangeAction = 'forget' | 'replace'
export interface MemoryChange {
  action: MemoryChangeAction
  fact: string
  replacement?: string
}

export interface MemoryPlan {
  changes: MemoryChange[]
  withdrawals: string[]
  additions: string[]
  requestedActions: MemoryChangeAction[]
  status?: 'ambiguous' | 'not_found'
}

export interface MemoryTarget {
  factId: string
  version: number
  ownerOrder: string
}

export type FactTransfer = [from: string, to: string]
export type TopicStamps = Map<string, string>
export interface TopicWindow { baseline: TopicStamps, denied: TopicStamps, failed: boolean }

export interface MemoryRecord {
  count: number
  writers: number
  active: Set<MemoryTurn>
  memory: string
  soul: string
  homePath: string
  indexed: boolean
  topicWindow?: TopicWindow
}

export interface TurnSelection {
  source: string
  version: number
  picks: string[]
  changes: string[]
}

export interface MemoryTurn {
  id: string
  chatId: string
  messageId: string
  query: string
  writable: boolean
  readOnly: boolean
  record: MemoryRecord
  initialSoul: string
  initialMemory: string
  picks: Set<string>
  changes: Map<string, { change: MemoryChange, target: MemoryTarget }>
  version: number
  order: string
  plan?: MemoryPlan
  status?: MemoryPlan['status'] | 'committed' | 'conflict'
  topics?: TopicStamps
  resumed?: boolean
  overlap?: boolean
  quoteOnly?: boolean
  conflicts?: Set<string>
  recoveredFiles?: string[]
  ownSoul?: string
  ownMemory?: string
  ownTopics?: string[]
  receipt?: { added: string[], removed: string[], topics: string[], soul: boolean }
}

export interface MemoryRun {
  id: string
  botId: string
  at: number
  beforeMemory: string
  afterMemory: string
  homeCursor: number
  sideCursor: number
  state: 'applying' | 'applied' | 'undoing' | 'undone'
  fileCopies: string
}

export interface StoredMemoryRun extends MemoryRun { summary: string }
export interface MemorySummary extends Partial<Pick<OrganizedMemory, 'filed' | 'merged' | 'retired' | 'mergedFacts' | 'replaced'>> {
  source?: 'manual' | 'undo' | 'tidy' | 'turn' | 'suggestion'
  undoOf?: string
  undoable?: boolean
  learned?: string[]
  automatic?: string[]
  removed?: string[]
  evidence?: MemoryEvidence[]
  chats?: number
  tookMs?: number
  checkpoint?: MemoryCheckpoint
  chatTitle?: string
  change?: { added: string[], removed: string[] }
  _intermediate?: string
  _ownerOrder?: string
  _ownerRow?: boolean
  _transfers?: FactTransfer[]
  _sourceHashes?: Record<string, string>
  _added?: string[]
  _removed?: string[]
  _undoId?: string
  _undoneAt?: number
  _homeChatId?: string | null
  _homeAnchor?: string | null
  _changes?: number
}
