// SQLite keeps booleans as integers and nested fields as JSON. Public snapshot
// types describe decoded values. Keep the two representations distinct.
import type { AgentAccount } from './adapters/types.mts'
import type { Attachment, ChatMember, NamedEntity, TokenMetrics, Message, Task } from '../shared/renderer-models.mts'

export interface AccountRow {
  id: string
  provider: string
  identity: string
  info: string
  note: string
}
export interface StoredAccount extends AgentAccount {
  note: string
  gatewayUrl?: string
  appInstalled?: boolean
}
export interface BotRow extends NamedEntity {
  ordinary?: false
  provider?: string
  accountId: string
  archived: number
  cwd: string
  model: string
  effort: string
}
export interface ChatRow extends NamedEntity {
  kind: 'direct' | 'group' | 'agent'
  updatedAt: string
}
export interface ThreadRow extends ChatMember {
  accountId: string
  threadId: string
  cwd: string
}
export interface MessageRow {
  id: string
  chatId: string
  botId: string | null
  author: string
  name: string
  text: string
  createdAt: string
  recipients: string
  taskId: string | null
  publishSeq: number | null
  replyToMessageId: string | null
  nativeThreadId: string | null
  segments: string | null
  terminalParts: string | null
  terminalBefore: string | null
  inputMeta: string | null
}
export type StagedMessage = Message & Partial<Pick<MessageRow, 'inputMeta'>> & { terminalInput?: number }
export type DecodedTask = Task & Pick<TaskRow, 'verifiedKey' | 'groupCutoff' | 'chatItemId'>

export interface TimelineRow extends MessageRow {
  arrival: number
  position: number
  atPosition: number
}
export interface TaskRow extends ChatMember {
  id: string
  accountId: string
  messageId: string
  status: string
  tool: string
  identity: string
  error: string
  events: string
  approval: string | null
  createdAt: string
  verifiedKey: string
  runSettings: string
  startedAt: string | null
  completedAt: string | null
  authExpired: number
  totalTokens: number | null
  turnStats: string | null
  inherited: number | null
  groupCutoff: number | null
  chatItemId: string | null
}
export interface ComposerRow extends ChatMember {
  model: string | null
  effort: string | null
  permission: string
  planMode: number
}
export type MetricsRow = Omit<TokenMetrics, `session${string}`> & {
  lastTaskId: string
  priorInputTokens: number
  priorCachedTokens: number
  priorOutputTokens: number
  priorDurationMs: number
}
export interface AttachmentRow extends Attachment {
  scope: string
  messageId: string | null
}
export interface FolderRow {
  id: string
  fileCount: number
  skippedCount: number
  entries: string
}
export interface ProjectRow extends NamedEntity {
  pinned: number
  sectionId: string | null
}
export interface QuotaRow {
  accountId: string
  model: string
  windows: string
  updatedAt: string
}
export type NativeThread = Omit<ThreadRow, 'botId' | 'chatId'>
