import type { FieldsOf } from './common.mts'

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

export type MemoryFacts = { revision: string, lineCount: number, facts: MemoryFact[] }
export type MemoryExcerpt = { id: string, at: string, text: string }
export type PendingMemory = FieldsOf<MemorySuggestion> & { id: string, at: number, count: number }

export interface MemoryCheckpoint { at: string, seq: number }
export interface MemoryReplacement { before: string, after: string, originalLine?: string }
export interface MemorySuggestion { text: string, messageIds: string[] }
export interface MemoryEvidence extends MemorySuggestion { kind: string }
export type MemoryCopies = Record<string, string[]>
export type FactTransfer = [from: string, to: string]

export interface MemoryChanges {
  filed: { topic: string, count: number }[]
  merged: number
  retired: { line: string, reason: string }[]
  mergedFacts: { kept: string, archived: string[] }[]
  replaced: MemoryReplacement[]
}

export interface MemorySummary extends Partial<MemoryChanges> {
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
  // Earlier history payloads also carry optional undo and provenance metadata.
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

export type MemoryHistoryRow = FieldsOf<MemorySummary> & {
  id: string
  at: number
  topicLines: MemoryCopies
  undone: boolean
}
