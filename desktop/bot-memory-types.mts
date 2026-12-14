import type { MemoryChanges, MemoryReplacement, MemorySuggestion, MemoryEvidence, MemoryCopies } from '../shared/contracts/bot-memory.mts'
export type {
  MemoryCheckpoint, MemoryReplacement, MemorySuggestion, MemoryEvidence, MemoryCopies,
  FactTransfer, MemorySummary,
} from '../shared/contracts/bot-memory.mts'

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
export interface ExtractionResult {
  memory: string
  automatic: string[]
  learned: string[]
  replaced: MemoryReplacement[]
  evidence: MemoryEvidence[]
  suggestions: MemorySuggestion[]
  skipped: SkippedOperation[]
}

export interface OrganizedMemory extends MemoryChanges {
  memory: string
  copies: MemoryCopies
  skipped: SkippedOperation[]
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
