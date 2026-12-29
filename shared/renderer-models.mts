import type { Schedule } from './contracts/schedules.mts'
import type { NamedEntity } from './contracts/common.mts'
import type { Account, Quota, AgentSettings, AgentVersion, AgentUpdate } from './contracts/accounts.mts'
import type { BotConfig, BotGroupMode } from './contracts/bot-profile.mts'
import type { Channel } from './contracts/channels.mts'
import type { BotItem as ItemRecord, ItemStatus } from './contracts/bot-items.mts'
import type { SharedAutomation, ShareServices as SharedServices } from './contracts/sharing.mts'
import type {
  ActivityDetails, AgentExtension, AgentModel, AgentOptions, ComposerActions as NativeComposerActions,
  ContextUsage as NativeUsage, Subagent, TranscriptEntry, TurnMetrics, TurnStats as NativeStats,
} from './contracts/agents.mts'

export type { ScheduleRule, ScheduleRun, Schedule } from './contracts/schedules.mts'
export type { NamedEntity, LocalePair, Labels } from './contracts/common.mts'
export type {
  Account, QuotaWindow, Quota, AgentPreferences, AgentSettings, AgentUpdate, AgentVersion,
  DetectedAgent, ProfileStats,
} from './contracts/accounts.mts'
export type { BotConfig, BotAccess, SoulFile } from './contracts/bot-profile.mts'
export type { MemoryFact, MemoryHistoryRow } from './contracts/bot-memory.mts'
export type { ChannelGroup, ChannelAccess, Pairing, SlackApp, Channel } from './contracts/channels.mts'
export type { ItemChange, ItemLink, ItemEvent as ItemActivity, ItemStatus } from './contracts/bot-items.mts'
export type { CatalogEntry as ModelOption, SlashCommand } from './contracts/agents.mts'
export type {
  SharedSchedule, SharedEvent, SharedAutomation, AutomationChoices, AutomationSelection,
  SkillPreview as ShareSkill, ShareStatus as CloudStatus, BotTemplate, SharedSetup,
} from './contracts/sharing.mts'
export type { PeerRoster, PeerSettings } from './contracts/peers.mts'

export interface Project extends NamedEntity {
  pinned: boolean
  sectionId: string | null
  folders: string[]
}

export interface Avatar {
  avatar?: string | null
  avatarColor?: string | null
  avatarOutfit?: string | null
  avatarRevision?: number
}

// Ordinary CLI agents and remote group members can appear beside local Bots.
export interface Participant extends NamedEntity, Avatar {
  soulPending?: boolean
  accountId?: string | null
  provider?: string
  computer?: string
  cwd?: string
  model?: string
  effort?: string
  archived?: boolean
  paused?: boolean
}

export interface PeerMember extends Participant {
  hostId: string
  botId: string
  computer: string
  provider: string
}

export interface MaintenanceRun {
  at: number
  trigger: string
  status: string
  added?: number
  changes?: number
  checked?: number
  skipped?: string[]
  issues?: {code: string, source?: string}[]
}

export interface Suggestion {
  id: string
  title: string
  link: string | null
  why: string
  createdAt: number
  seen: 0 | 1
}

export type { ItemQuestion, ItemAnswer } from './bot-item-questions.mts'

export interface BotItem extends ItemRecord {
  storedStatus?: ItemStatus
  stale?: boolean
}

export interface Bot extends Participant, BotConfig {
  accountId: string
  archived: boolean
  paused: boolean
  cwd: string
  model: string
  effort: string
  homeChatId: string | null
  homeError: boolean
  homePath: string | null
  items: BotItem[]
  patrolRunning: boolean
  tidyRunning: boolean
  tidyStopped: boolean
  soulPending: boolean
  lastPatrol: number | null
  lastTidy: number | null
  patrolRuns: MaintenanceRun[]
  tidyRuns: MaintenanceRun[]
  memoryVersion?: string
  soulVersion?: number
  suggestions: Suggestion[]
  sharedAutomation?: SharedAutomation
}

export interface Session {
  id: string
  kind: "agent" | "direct" | "group"
  name?: string
  members: string[]
  projectId?: string | null
  initialProjectCwd?: string | null
  accountId?: string | null
  provider?: string
  actorId?: string
  peerMembers?: PeerMember[]
  botGroup?: boolean
  replyMode?: BotGroupMode
  sideBotId?: string
  homeBotId?: string
  channelBotId?: string
}

export interface ChatDraft extends Session {
  terminal?: boolean
  legacyHome?: boolean
  folder?: string
}

export interface SlackMirror {
  chatId: string
  botId: string
  teamId: string
  room: string
  enabled: number
  external: number
  chosen: number
  posted: string | null
}

export interface Chat extends Session {
  name: string
  creationOrder: number
  updatedAt: string
  pinned: boolean
  unread: boolean
  archived: boolean
  sectionId: string | null
  sourceChatId: string | null
  canSelectInitialProject: boolean
  openMode?: "terminal"
  tidyNotes?: {runId: string, after: string | null, changes: number}[]
  slackMirror?: SlackMirror
}

export interface Attachment extends NamedEntity {
  kind: string
  size: number
  fileCount?: number
  skippedCount?: number
}

export interface Region {
  x: number
  y: number
  width: number
  height: number
}

export interface Annotation {
  id: string
  source: string
  text?: string
  comment?: string
  sourceId?: string
  locator?: string
  imageId?: string
  startOffset?: number
  endOffset?: number
  region?: Region
}

export interface Segment {
  phase?: string
  id: string
  text: string
}

export interface Message extends NamedEntity {
  chatId: string
  botId: string | null
  taskId: string | null
  author: string
  text: string
  createdAt: string
  recipients: string[]
  publishSeq: number | null
  replyToMessageId: string | null
  nativeThreadId: string | null
  attachments: Attachment[]
  segments: Segment[] | null
  editable?: boolean
  annotationSuffix?: string
  draftDigest?: string
  peerAnswer?: boolean
  peerAsks?: (Pick<PeerMember, "id" | "name" | "computer" | "hostId" | "botId"> & {state: string, error: string})[]
}

export interface RunSettings {
  model?: string | null
  effort?: string | null
  permission?: string | null
  planMode?: boolean
}

export interface TaskRunSettings extends RunSettings {
  scheduledGroup?: boolean
  workerInternal?: boolean
  requiresPlugin?: boolean
  slashCommand?: string
  goalObjective?: string
  extensionIds?: string[]
  extensionLabels?: string[]
  guestMention?: boolean
  reviewItemWrites?: boolean
}

// Persisted threads may contain status names from older providers.
export interface SubagentInfo extends Omit<Subagent, 'status'> {
  status: string
}

export interface FileChange {
  path: string
  kind?: string
  mode?: string
  added?: number
  removed?: number
}

export interface TaskEvent extends Omit<ActivityDetails, 'files'> {
  changed?: string[]
  memory?: {added: string[], removed: string[], topics: string[], soul: boolean}
  text?: string
  title?: string
  category?: string
  label?: string
  callId?: string
  detail?: string
  output?: string
  exitCode?: number
  files?: FileChange[]
  filePath?: string
  url?: string
  source?: {url?: string, title?: string}
  agent?: SubagentInfo
  segment?: number
  observedAt?: number
}

export interface ApprovalQuestion {
  id: string
  question: string
  isOther?: boolean
  options: {label: string, description?: string}[]
}

export interface QuestionRequest {
  requestedAt?: number
  kind: "questions"
  id: string
  questions: ApprovalQuestion[]
}

export interface DispatchFileReceipt {
  name: string
  size: number
  sha256: string
}

export interface DispatchFileRequest {
  requestedAt?: number
  id: string
  kind: "dispatchFiles"
  recipientId: string
  recipientName: string
  detail: string
  item?: string
  files: {id: string; name: string; size: number}[]
}

export type Approval = QuestionRequest | DispatchFileRequest | {id: string, requestedAt?: number, kind?: "permission" | "approval", title?: string, detail?: string}

export interface TurnStats extends NativeStats, Partial<Pick<TurnMetrics, 'inputTokens' | 'outputTokens' | 'cacheHitPercent'>> {
  ttftMs?: number
}

export interface UsageLimit {
  provider: string
  next?: {id: string; label: string; automatic: boolean}
  reason?: 'only' | 'paused' | 'sign-in' | 'spent' | 'busy' | 'billing' | 'profile'
  resetsAt?: number | null
  automatic: boolean
  queued: boolean
  endedAt: number
}

export interface ServiceCard {
  id: string
  botId: string
  kind: string
  state: string
  needsKey: boolean
  target: string
}

export interface WorkerProgress {
  id: string
  key: string
  mode: string
  status: string
  depth: number
  provider: string
  reviewer?: string
  task: string
  dependsOn: string[]
  acceptance?: string
  cwd?: string
  branch?: string
  version?: string
  reused?: boolean
  result: string
}
export interface Task {
  queue?: {key:string; paused:boolean; editable:boolean}
  steerKey?: string
  memberDelivery?: boolean
  workers?: {state:string; jobs:WorkerProgress[]; delivery?:string}
  id: string
  chatId: string
  botId: string
  accountId: string
  messageId: string
  status: string
  tool: string
  identity: string
  error: string
  events: TaskEvent[]
  approval: Approval | null
  createdAt: string
  startedAt: string | null
  completedAt: string | null
  turnStats: TurnStats
  totalTokens: number | null
  authExpired: boolean
  inherited?: number | null
  chatItemId?: string | null
  runSettings: TaskRunSettings | null
  usageLimit?: UsageLimit
  serviceCards?: ServiceCard[]
}

export interface SideChat {
  chatId: string
  parentId: string
  botId: string
  accountId: string
  messages: Message[]
  tasks: Task[]
}

export interface Assignment {
  files?: DispatchFileReceipt[]
  selectionReason?: string | null
  handoffAccepted?: number | null
  parentTaskId: string
  resumeTaskId: string | null
  stopped: number
  mode: string
  childStatus: string
}

export interface Delegation extends Assignment {
  id: string
  sourceChatId: string
  childChatId: string
  childTaskId: string
  childBotId: string
}

export interface GroupReview extends Assignment {
  deliveryTree?: number
  chatId: string
  reviewTaskId: string
  detachedSession: number
  unread: number
  writerId: string
  reviewerId: string
}

export interface ChatMember {
  chatId: string
  botId: string
}

export interface ContextUsage extends ChatMember, NativeUsage {
  model: string
  updatedAt: string
}

export interface TokenMetrics extends ChatMember {
  model: string
  updatedAt: string
  turnCount: number
  inputTokens: number
  cachedInputTokens: number
  cacheCreationTokens: number
  outputTokens: number
  reasoningTokens: number
  durationMs: number
  tokensPerSecond: number | null
  cacheHitPercent: number | null
  sessionInputTokens: number
  sessionCachedTokens: number
  sessionOutputTokens: number
  sessionDurationMs: number
  sessionTokensPerSecond: number | null
  sessionCacheHitPercent: number | null
}

// Snapshot after private account fields are removed and database JSON columns are decoded.
export interface WorkspaceSnapshot {
  pluginRevision?: number
  revision: number
  replies?: never
  onboarded: boolean
  accounts: Account[]
  bots: Bot[]
  projects: Project[]
  chatSections: NamedEntity[]
  chats: Chat[]
  messages: Message[]
  tasks: Task[]
  sideChats: SideChat[]
  quotas: Quota[]
  botDelegations: Delegation[]
  groupReviews: GroupReview[]
  composerSettings: (ChatMember & RunSettings)[]
  botPermissionDefaults: {botId: string, permission: string}[]
  projectPermissionDefaults: {projectId: string, provider: string, permission: string}[]
  agentPermissionDefaults: Record<string, string>
  chatAgentPermissions: {chatId: string, botId: string, permission: string}[]
  permissionModes: Record<string, string[]>
  contextUsage: ContextUsage[]
  tokenMetrics: TokenMetrics[]
  channels: Channel[]
  schedules: Schedule[]
  nativeThreads: (ChatMember & {threadId: string, cwd: string})[]
  agentSettings: AgentSettings
  agentVersions: Record<string, AgentVersion>
  agentUpdates: Record<string, AgentUpdate>
  taskAwake?: import('./contracts/power.mts').TaskAwakeStatus
  notifications: Record<string, boolean>
  desktopNotificationsSupported: boolean
}

// Cached selections and gateway model lists can omit optional catalog metadata.
export type Extension = Pick<AgentExtension, 'id' | 'label'> & Partial<AgentExtension>
export type NativeModel = Pick<AgentModel, 'id'> & Partial<AgentModel>
export type ModelCatalog = Partial<Omit<AgentOptions, 'models'>> & { models: NativeModel[], cached?: boolean }
export type ComposerActions = Pick<NativeComposerActions, 'extensions'> & Partial<NativeComposerActions> & {cached?: boolean}

export interface SubagentEntry extends Pick<TranscriptEntry, 'id' | 'text'> {
  role: string
  meta?: TaskEvent
}

export type ShareServices = Required<SharedServices>
