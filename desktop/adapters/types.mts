// The desktop host and all native adapters exchange only these values. Wire
// formats (ACP, app-server, stream-json and Pi) stay inside each adapter.
import type {
  CatalogEntry, AgentOptions, ComposerActions, ContextUsage, TurnStats, TurnMetrics, Subagent,
  ActivityDetails, TranscriptEntry, ThreadGoal,
} from '../../shared/contracts/agents.mts'
import type { OwnServer } from '../../shared/contracts/bot-resources.mts'
import type { DispatchMode } from '../../shared/bot-dispatch-intent.mts'
import type { QuotaReport, QuotaWindow } from '../../services/claude-gateway/rate-limits.mts'
import type { Awaitable } from '../../shared/async-types.mts'
import type { AccountFields } from '../account-fields.mts'

export type {
  CatalogEntry, AgentModel, AgentOptions, AgentExtension, SlashAction, SlashCommand,
  ComposerActions, ContextUsage, TurnStats, TurnMetrics, SubagentStatus, Subagent, ActivityFile,
  ActivityDetails, TranscriptMeta, TranscriptEntry, ThreadGoal,
} from '../../shared/contracts/agents.mts'
export type { OwnServer } from '../../shared/contracts/bot-resources.mts'
export type { Awaitable, QuotaReport, QuotaWindow }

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
