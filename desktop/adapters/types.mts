// The desktop host and all native adapters exchange only these values. Wire
// formats (ACP, app-server, stream-json and Pi) stay inside each adapter.
import type { DispatchMode } from '../../shared/bot-dispatch-intent.mts'
import type { QuotaReport, QuotaWindow } from '../../services/claude-gateway/rate-limits.mts'
export type { QuotaReport, QuotaWindow }

import type { Awaitable } from '../../shared/async-types.mts'
export type { Awaitable }
import type { AccountFields } from '../account-data.mts'
// Native login inspection never returns a connection to a hosted gateway.
export type LoginState = Exclude<AccountFields['loginState'], 'gateway' | undefined>
export type AccountStatus = AccountFields['status']

export interface Detection extends AccountFields {
  identity?: string | null
  configFound?: boolean
  requiresAuthorization?: boolean
  provider?: string
}

export interface DetectRequest {
  source: string
  bin?: string | null
  appInstalled?: boolean
  cliInstalled?: boolean
  managed?: boolean
  signal?: AbortSignal
  checkExternalSource?: (source: string) => Promise<unknown>
}
export interface NativeRequest extends DetectRequest { bin: string }
export interface LoginRequest extends NativeRequest { openUrl: (url: string) => Awaitable<unknown> }
export interface PrepareRequest {
  candidate: Detection & DetectRequest & { identity: string }
  existing?: AgentAccount | null
  threadIds?: string[]
  isLogin?: boolean
  profile: string
}

export interface CatalogEntry { id: string; label: string }
export interface GatewayConnection {
  url: string
  key: string
  models: CatalogEntry[]
  nativeSource?: string
  pluginCache?: string
  readQuota?: (model: string | undefined, signal: AbortSignal) => Awaitable<QuotaReport | null | undefined>
}
export interface AgentAccount extends Detection {
  id: string
  provider: string
  identity: string
  bin: string
  source: string
  name?: string
  gateway?: GatewayConnection
}
export interface AgentBot { id?: string; model?: string; effort?: string }
export interface AccountRequest { account: AgentAccount; signal: AbortSignal }
export interface QuotaRequest extends AccountRequest { model?: string; modelFamily?: string }
export interface Subscription { key: string; email?: string; plan?: string | null }
export interface AgentModel extends CatalogEntry {
  efforts: CatalogEntry[]
  defaultEffort?: string
}
export interface AgentOptions {
  models: AgentModel[]
  efforts: CatalogEntry[]
  defaultModel?: string
  defaultEffort?: string
  reason?: string
}
export interface AgentExtension extends CatalogEntry {
  kind: 'app' | 'skill' | 'plugin'
  description?: string
}
export type SlashAction =
  | { action: 'extension'; extensionId: string; reason?: string }
  | {
      action: 'prompt' | 'unavailable' | 'quota' | 'context' | 'permission' | 'compact'
        | 'review' | 'plan' | 'model' | 'goal' | 'skills' | 'new' | 'fork' | 'mcp'
      extensionId?: never
      reason?: string
    }
export type SlashCommand = SlashAction & {
  name: string
  description: string
  title?: string
  argumentHint?: string
}
export interface ComposerActions {
  plan: boolean
  goal: boolean
  autoReview: boolean
  extensions: AgentExtension[]
  slashCommands: SlashCommand[]
  activePlugins?: AgentExtension[]
  maxExtensions?: number
  workspaceAuto?: boolean
  note?: string
}

export interface ContextUsage { used: number; limit: number; model?: string }
export interface TurnStats {
  model?: string
  steps?: number
  modelTimeMs?: number
  costUsd?: number
}
export interface TurnMetrics extends TurnStats {
  inputTokens: number
  cachedInputTokens: number
  cacheCreationTokens: number
  outputTokens: number
  reasoningTokens: number
  durationMs: number
  tokensPerSecond: number | null
  cacheHitPercent: number | null
}

export type SubagentStatus = 'pendingInit' | 'running' | 'dispatched' | 'unconfirmed'
  | 'interrupted' | 'completed' | 'errored' | 'shutdown' | 'notFound'
export interface Subagent {
  id: string
  status: SubagentStatus
  name?: string
  nativeThreadId?: string
  model?: string
  effort?: string
}
export interface ActivityFile {
  path: string
  mode: 'add' | 'update' | 'delete'
  added?: number
  removed?: number
}
export interface ActivityDetails {
  kind?: string
  status?: string
  command?: string
  commandKind?: 'read' | 'search' | 'list' | 'exec'
  path?: string
  line?: number
  query?: string
  files?: ActivityFile[]
}
export interface ToolActivity extends ActivityDetails {
  type: 'tool'
  value: string
  agent?: Subagent
  source?: {url?: string; title: string}
  label?: string
  detail?: string
  callId?: string
  exitCode?: number
  output?: string
}
export interface TranscriptMeta extends ActivityDetails {
  output?: string
  detail?: string
  exitCode?: number
  category: 'command' | 'web' | 'edit' | 'read' | 'search' | 'mcp'
  title?: string
  url?: string
}
export interface TranscriptEntry {
  id: string
  role: 'user' | 'assistant' | 'activity'
  text: string
  meta?: TranscriptMeta
}
export interface ThreadGoal {
  objective: string
  status: string
  tokenBudget: number | null
  tokensUsed?: number
  timeUsedSeconds?: number
}
export type AgentEvent =
  | {type: 'identity'; value: string; key?: string}
  | {type: 'session' | 'title'; value: string}
  | {type: 'text'; value: string; itemId?: string; phase?: string}
  | {type: 'context'; value: ContextUsage}
  | {type: 'metrics'; value: TurnMetrics}
  | {type: 'turnStats'; value: TurnStats}
  | {type: 'quota'; value: QuotaReport}
  | {type: 'goal'; value: ThreadGoal | null}
  | {type: 'agentTranscript'; agent: {id: string}; entries: TranscriptEntry[]}
  | ToolActivity
export type AgentEmit = (event: AgentEvent) => Awaitable<void>
export type AgentApprove = (request: {title: string; detail: string}) => Awaitable<boolean>
export interface AgentQuestion {
  id: string
  question: string
  header?: string
  isSecret?: boolean
  isOther?: boolean
  options?: { label: string; description?: string }[]
}
export type AgentAnswers = Record<string, { answers: string[] }>
export type AgentAsk = (questions: AgentQuestion[]) => Awaitable<AgentAnswers | null | false>

export interface Assignment { botId: string; task: string; mode?: DispatchMode }
export interface ReviewDelegation {
  members?: { id: string; name: string; provider: string; modes?: DispatchMode[] }[]
  request?: (assignment: Assignment, key: string) => Awaitable<unknown>
  requestBatch?: (assignments: Assignment[], key: string) => Awaitable<unknown>
  crossChat?: boolean
}
export interface HostTool {
  definition: {name: string; description?: string; inputSchema?: object}
  call(args: Record<string, unknown>): Awaitable<unknown>
}
export interface ItemTool extends HostTool { instructions?: string; companions?: HostTool[] }
export type OwnServer =
  | {name: string; url: string; command?: never; args?: never}
  | {name: string; command: string; args: string[]; url?: never}
export interface AgentAttachment { path: string; mimeType: string }
export interface InlineImage { type: 'image'; mimeType: string; data: string }
export interface FollowupRequest extends AccountRequest {
  bot: AgentBot
  instructions: string
  transcript: string
  prompt: string
  images?: InlineImage[]
}

export interface AgentScope extends AccountRequest {
  bot: AgentBot
  cwd: string
  chatId?: string
  threadId?: string | null
  permission?: string
  protectedPaths?: string[]
}
export interface AgentTask extends AgentScope {
  prompt: string
  emit: AgentEmit
  approve: AgentApprove
  ask?: AgentAsk
  attachments?: AgentAttachment[]
  sessionLifetime?: AbortSignal
  reviewDelegation?: ReviewDelegation
  itemTool?: ItemTool
  ownServers?: OwnServer[]
  legacyBotCwd?: string
  slashCommand?: string
  publicReview?: boolean
  planMode?: boolean
  extensionIds?: string[]
  goalObjective?: string
  resumeGoal?: boolean
  tokenBudget?: number | null
  titleRequest?: () => string | false | null | undefined
  recoverSession?: (id: string) => string
  adoptFork?: (parentId: string, childId: string) => Awaitable<void>
}
export interface GoalRequest extends AgentScope {
  action: 'get' | 'set' | 'clear'
  objective?: string
  status?: string
  tokenBudget?: number | null
  onSession?: (threadId: string) => Awaitable<void>
}
export interface ForkRequest { destinationChatId: string; destinationCwd?: string }
export interface TerminalRequest extends AgentScope { args: string[] }
export interface TerminalProgram {
  command: string
  args: string[]
  env: NodeJS.ProcessEnv
  close?: () => Awaitable<unknown>
}

// A non-managed CLI may only support terminal launches. The host checks each
// optional capability before exposing an action or starting background work.
export interface AgentAdapter {
  permissionModes: readonly string[]
  detect(input: DetectRequest): Awaitable<Detection>
  prepare(input: PrepareRequest): Promise<Detection>
  run(task: AgentTask): Promise<void>
  login?(input: LoginRequest): Promise<void | Detection>
  inspectNative?(input: NativeRequest): Promise<LoginState>
  hasStagedLogin?(input: {source: string}): Promise<boolean>
  subscription?(input: AccountRequest): Promise<Subscription | null>
  options?(input: AccountRequest): Promise<AgentOptions>
  quota?(input: QuotaRequest): Awaitable<QuotaReport | null | undefined>
  composerActions?(scope: AgentScope): Promise<ComposerActions>
  followupSuggestion?(input: FollowupRequest): Promise<string | null>
  answerPeerQuestion?(input: FollowupRequest): Promise<string | null>
  terminal?(input: TerminalRequest): Promise<TerminalProgram>
  slashInfo?(scope: AgentScope, input: {name: string}): Promise<{title: string; lines: string[]}>
  forkChat?(scope: AgentScope, input: ForkRequest): Promise<{threadId: string; discard(): Promise<unknown>}>
  threadGoal?(scope: GoalRequest): Promise<{threadId: string | null; goal: ThreadGoal | null}>
}
export type AgentAdapters = Record<string, AgentAdapter>
