import type { ReplyDelta } from '../workspace-updates.mts'
import type { SectionUpdate } from '../workspace-sections.mts'
import type { Source } from '../conversation-sources.mts'
import type { Message, SideChat, Task, WorkspaceSnapshot } from '../renderer-models.mts'

// A directory is authoritative for navigation, never for message existence.
export type WorkspaceDirectory = Omit<WorkspaceSnapshot, 'revision' | 'replies' | 'messages' | 'tasks' | 'sideChats'>
export interface ViewVersion {
  epoch: string
  revision: number
  chatId: string | null
  generation: number
}

export type ReadReason = 'initial' | 'manual' | 'selection' | 'merge' | 'clock' | 'resume'
export interface ViewRequest {
  requestId?: number
  generation?: number
  reason?: ReadReason
  chatId: string | null
  draftChatIds?: string[]
  since?: ViewVersion
}

export type HistoryAnchor =
  | { kind: 'latest' }
  | { kind: 'before' | 'after'; cursor: string }
  | { kind: 'around'; messageId: string }
  | { kind: 'task'; taskId: string }
export interface HistoryRequest {
  chatId: string
  anchor: HistoryAnchor
}
export interface HistoryPage {
  chatId: string
  messages: Message[]
  related: Message[]
  answered: string[]
  tasks: Task[]
  before: string | null
  after: string | null
}

export type HistoryResult = { kind: 'page'; page: HistoryPage } | { kind: 'gone' | 'expiredCursor' }

export type DraftReceipt = { chatId: string } & (
  | { draftDigest: string }
  | { text: string; recipients: string[]; hasAttachments: boolean }
)
export interface RequestPreview {
  id: string
  kind: 'questions' | 'approval' | 'dispatchFiles'
  preview: string
  at: number
}
export type ActiveTask = Pick<Task, 'id' | 'chatId' | 'botId' | 'status' | 'usageLimit'> & {
  request?: RequestPreview
  side?: true
}
export interface BotPreview {
  id: string
  chatId: string
  botId: string
  text: string
}
export type AgentTask = Pick<Task, 'id' | 'chatId' | 'botId' | 'accountId' | 'createdAt' | 'status'> & {
  events: Pick<Task['events'][number], 'agent' | 'observedAt'>[]
}
export interface ViewActivity {
  tasks: ActiveTask[]
  sideRequests?: ActiveTask[]
  usage: [string, { today: number; week: number; month: number }][]
  previews: BotPreview[]
  live: Pick<WorkspaceSnapshot, 'messages' | 'tasks'>
  agents: AgentTask[]
}

export interface DelegationFacts {
  tasks: (Pick<Task, 'id' | 'messageId' | 'status' | 'botId' | 'createdAt' | 'error'> & { deliveryError: string })[]
  messages: Pick<Message, 'id' | 'author' | 'name' | 'taskId' | 'text' | 'createdAt'>[]
}
interface Envelope {
  schema: 1
  requestId: number
  version: ViewVersion
}
export interface ViewReset extends Envelope {
  refreshAt: number
  reason: ReadReason | 'structure' | 'gap' | 'unknown'
  delegations: DelegationFacts
  kind: 'reset'
  directory: WorkspaceDirectory
  page: HistoryPage | null
  activity: ViewActivity
  receipts: DraftReceipt[]
  sideChats: SideChat[]
}
export interface ViewSummary extends Envelope, Pick<ViewReset, 'directory' | 'delegations' | 'sideChats' | 'refreshAt'> {
  kind: 'summary'
  since: ViewVersion
  activity: Pick<ViewActivity, 'tasks' | 'previews' | 'usage' | 'sideRequests'>
}
export interface ViewDelta extends Envelope {
  kind: 'delta'
  since: ViewVersion
  replies: ReplyDelta[]
  sections: SectionUpdate[]
  previews?: BotPreview[]
  invalidateHistory?: boolean
  invalidateSide?: boolean
}
export type ViewResult = ViewReset | ViewSummary | ViewDelta

export interface MessageSearchFilters {
  scope:'messages'
  includeArchived?:boolean
  projectId?:string
  botId?:string
  since?:number
}
export interface MessageSearchDetail {
  author:string
  name:string
  createdAt:string
  snippet:{before:string;match:string;after:string}
}
export type SearchRequest = { query: string; cursor?: string } & (
  | { scope: 'workspace' }
  | MessageSearchFilters
  | { scope: 'bot'; botId: string }
  | { scope: 'chat'; chatId: string }
)
export interface SearchHit {
  detail?:MessageSearchDetail
  chatId: string
  messageId: string
}
export interface SearchPage {
  hits: SearchHit[]
  next: string | null
}
export interface PromptExcerpt {
  id: string
  text: string
}
export type BotRun = Pick<Task, 'id' | 'messageId' | 'createdAt' | 'status' | 'chatId'> & { text: string }
export type RecentOutcome = Pick<Task, 'id' | 'botId' | 'chatId'> & {
  status: 'done' | 'failed'
  text: string
  at: string
}
export type PanelRequest =
  | { kind: 'outcomes'; status: RecentOutcome['status'] }
  | { kind: 'runs'; botId: string; cursor?: string }
  | { kind: 'bot'; botId: string }
  | { kind: 'turns'; chatId: string; cursor?: string }
  | { kind: 'prompts'; chatId: string; ids: string[] }
  | { kind: 'preview'; chatId: string; messageId: string }
  | { kind: 'chatPreview'; chatId: string }
  | { kind: 'sources'; chatId: string; cursor?: string }
  | { kind: 'files'; chatId: string; cursor?: string }
  | { kind: 'side'; chatId: string; parentId: string; botId: string; accountId: string; cursor?: string }
export type PanelResult =
  | { kind: 'outcomes'; rows: RecentOutcome[] }
  | { kind: 'runs'; runs: BotRun[]; next: string | null }
  | { kind: 'bot'; previews: [string, string][]; agents: AgentTask[] }
  | { kind: 'turns'; turns: string[]; next: string | null }
  | { kind: 'prompts'; prompts: PromptExcerpt[] }
  | { kind: 'preview'; text: string }
  | { kind: 'chatPreview'; text: string }
  | { kind: 'sources'; sources: Source[]; next: string | null }
  | { kind: 'files'; files: { id: string; name: string }[]; next: string | null }
  | { kind: 'side'; thread: SideChat; next: string | null }
export type PanelReply<K extends PanelRequest['kind']> = Extract<PanelResult, { kind: K }>

export interface ViewInputs {
  readPanel: PanelRequest
  findMessages: SearchRequest
  readViews: ViewRequest
  readHistory: HistoryRequest
}
export interface ViewReplies {
  readPanel: PanelResult
  findMessages: SearchPage
  readViews: ViewResult
  readHistory: HistoryResult
}
