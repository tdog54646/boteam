import type { ScheduleRule } from './schedule-rule.mts'
// Public workspace data sent to the renderer. These shapes describe the snapshot
// after private account fields are removed and database JSON columns are decoded.
export type LocalePair = [zh: string, en: string]
export type Labels = Record<string, LocalePair>

export interface NamedEntity {
  id: string
  name: string
}

import type { AccountFields } from '../desktop/account-data.mts'
export interface Account extends Omit<AccountFields, 'credentialSource' | 'managed'> {
  id: string
  name?: string
  provider: string
  identity: string
  note: string
  bindingRevision: number
  gatewayUrl?: string
  subscription?: {key: string, email: string, plan: string, expiresAt: number}
}

import type {
  ActivityDetails, AgentExtension, AgentModel, AgentOptions, ComposerActions as NativeComposerActions,
  ContextUsage as NativeUsage, QuotaReport, QuotaWindow as NativeQuotaWindow, Subagent,
  TranscriptEntry, TurnMetrics, TurnStats as NativeStats,
} from '../desktop/adapters/types.mts'

export interface QuotaWindow extends Omit<NativeQuotaWindow, "resetsAt"> {
  resetsAt?: number | null
  label?: string
}

export interface Quota extends Pick<QuotaReport, 'scope'> {
  accountId: string
  model: string
  windows: QuotaWindow[]
  updatedAt: string
}

export interface AgentPreferences {
  enabled?: boolean
  openMode?: "terminal" | "chat"
  permission?: string
}

export interface AgentSettings extends Required<Pick<AgentPreferences, "openMode" | "permission">> {
  agents: Record<string, AgentPreferences>
  autoFallback: "full" | "native"
  autoContinueUsageLimits?: boolean
  defaultAgent: string | null
}

export interface AgentUpdate {
  id: string
  status: 'running' | 'success' | 'failed'
  code: number | null
  error: string | null
}

export interface AgentVersion {
  checking: boolean
  installed: string | null
  latest: string | null
  available: boolean | null
}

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

import type { BotConfig, BotGroupMode } from '../desktop/bot-types.mts'
export type { MemoryFact, BotConfig, BotAccess } from '../desktop/bot-types.mts'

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

export type { ItemChange, ItemLink, ItemEvent as ItemActivity, ItemStatus } from '../desktop/bot-item-types.mts'
import type { BotItem as ItemRecord, ItemStatus } from '../desktop/bot-item-types.mts'

export interface BotItem extends ItemRecord {
  storedStatus?: ItemStatus
  stale?: boolean
}

interface AutomationPart extends NamedEntity {
  prompt: string
  results: string
}

export interface SharedSchedule extends AutomationPart {
  rrule: string
  timezone?: string
}

export interface SharedEvent extends AutomationPart {
  source: string
  event: string
  textContains?: string
}

export interface SharedAutomation {
  schedules?: SharedSchedule[]
  eventSuggestions?: SharedEvent[]
  setupNote?: string
}

export interface AutomationChoices {
  schedules: (SharedSchedule & { key: string })[]
  eventSuggestions: (SharedEvent & { key: string })[]
  setupNote: string
}

export interface AutomationSelection extends Partial<AutomationChoices> {
  includeSetupNote?: boolean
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
  kind: "questions"
  id: string
  questions: ApprovalQuestion[]
}

export type Approval = QuestionRequest | {id: string, kind?: "permission" | "approval", title?: string, detail?: string}

export interface TurnStats extends NativeStats, Partial<Pick<TurnMetrics, 'inputTokens' | 'outputTokens' | 'cacheHitPercent'>> {
  ttftMs?: number
}

export interface UsageLimit {
  provider: string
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

export interface Task {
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
  chatId: string
  reviewTaskId: string
  detachedSession: number
  unread: number
  writerId: string
  reviewerId: string
}

export type { ScheduleRule }

export interface ScheduleRun {
  id: string
  startedAt: number
  source: string
  status: string
  error: string
  chatId: string | null
}

export interface Schedule extends NamedEntity {
  botId: string
  projectId: string | null
  prompt: string
  rule: ScheduleRule | null
  enabled: boolean
  busy: boolean
  nextRunAt: number | null
  revision: number
  runs: ScheduleRun[]
}

export interface ChannelGroup {
  room: string
  allowFrom: string[]
  requireMention: boolean
}

export interface ChannelAccess {
  allowFrom: string[]
  groups: ChannelGroup[]
  dmPolicy: 'pairing' | 'allowlist' | 'open' | 'disabled'
  delivery: {ackReaction: string, replyMode: 'first' | 'all' | 'off', chunkSize: number, mentionPatterns: string[]}
}

export interface Pairing extends NamedEntity {
  sender: string
  room: string
}

export interface SlackApp {appId: string, teamId: string, teamName: string, botUserId: string, owner: string}

import type { ChannelFields } from '../desktop/channels/fields.mts'
import type { ChannelStatus } from '../desktop/channels/types.mts'
export interface Channel {
  id: string
  access: ChannelAccess
  permission?: string | null
  permissionRevision?: string
  configured: boolean
  botId: string
  fields: ChannelFields
  enabled: boolean
  status: ChannelStatus | 'disconnected'
  detail: string
  account: string
  qr: string
  pending: (Pairing & {expiresAt: number, code: string})[]
  setup: {setupId: string, status: ChannelStatus, qr: string, detail: string} | null
  slack?: SlackApp
  allowed: Pairing[]
  chats: (NamedEntity & {updatedAt: string, channel: string, unconfirmed: number})[]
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

export interface WorkspaceSnapshot {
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
  notifications: Record<string, boolean>
  desktopNotificationsSupported: boolean
}

export interface DetectedAgent {
  provider: string
  bin: string | null
  teamPanes?: boolean
}

export type { CatalogEntry as ModelOption, SlashCommand } from '../desktop/adapters/types.mts'

// Cached selections and gateway model lists can omit optional catalog metadata.
export type Extension = Pick<AgentExtension, 'id' | 'label'> & Partial<AgentExtension>
export type NativeModel = Pick<AgentModel, 'id'> & Partial<AgentModel>
export type ModelCatalog = Partial<Omit<AgentOptions, 'models'>> & { models: NativeModel[], cached?: boolean }
export type ComposerActions = Pick<NativeComposerActions, 'extensions'> & Partial<NativeComposerActions> & {cached?: boolean}

export interface SoulFile {
  soul: string
  revision: string
}

export type MemoryHistoryRow = ReturnType<import('../desktop/bot-memory-tidy.mts').BotMemoryTidy['history']>[number]

export interface SubagentEntry extends Pick<TranscriptEntry, 'id' | 'text'> {
  role: string
  meta?: TaskEvent
}

export interface ProfileStats {
  dailyTokens: {date: string, tokens: number}[]
  totalTokens: number
  undatedTokens: number
  peakTokens: number
  longestTaskMs: number
  longestStreak: number
  currentStreak: number
  topEffort?: {id: string, percent: number} | null
  topPlugins: {id: string, label: string, count: number}[]
  runCount: number
  uniqueSkills: number
  skillUses: number
}

import type { ShareServices as SharedServices } from '../desktop/bot-share-types.mts'
export type { SkillPreview as ShareSkill, ShareStatus as CloudStatus } from '../desktop/bot-share-types.mts'
export type { PeerRoster } from '../desktop/bot-peer-types.mts'
export type { BotTemplate } from '../desktop/bot-share-types.mts'
export type ShareServices = Required<SharedServices>

export type PeerSettings = ReturnType<import('../desktop/bot-peers.mts').BotPeers['view']>

export type SharedSetup = import('../desktop/bot-service-types.mts').ServiceReplies["sharedSetup"][number]
