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
export type QuotaBundle = QuotaReport & {related?:QuotaReport[]}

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
export interface LoginRequest extends NativeRequest {
  cloud?:import('../../shared/provider-accounts.mts').AntigravityAccess
  previous?:{source:string;threads:string[]}
  openUrl: (url: string) => Awaitable<unknown>
  offerLink?: (url:string)=>void
}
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
  cloud?:import('../../shared/provider-accounts.mts').AntigravityAccess
}
export interface AgentBot { id?: string; model?: string; effort?: string }
export interface AccountRequest { account: AgentAccount; signal: AbortSignal }
export interface SubscriptionRequest extends AccountRequest {
  reportUsage?: (report:QuotaBundle) => void
  reportEmail?: (email:string) => void
}
export interface ResetRequest extends AccountRequest {
  confirmed?: {proof: string; isCurrent: () => boolean}
}
export interface QuotaRequest extends AccountRequest { model?: string; modelFamily?: string }
export interface Subscription { key: string; email?: string; plan?: string | null; unscoped?: boolean }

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
  | {type: 'identity'; value: string; key?: string;skipAccountSwitch?:boolean}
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

export interface Assignment { botId: string; task: string; mode?: DispatchMode; reason?: string }
export interface ReviewDelegation {
  members?: { id: string; name: string; provider: string; modes?: DispatchMode[]; publicRole?: string; busy?: boolean; projectMatch?: boolean }[]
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
  onSteer?: (send:((text:string)=>Promise<void>) | null)=>void
  prompt: string
  emit: AgentEmit
  approve: AgentApprove
  ask?: AgentAsk
  attachments?: AgentAttachment[]
  sessionLifetime?: AbortSignal
  reviewDelegation?: ReviewDelegation
  managerInstructions?: string
  workerTools?: HostTool[]
  requireWorkerTools?: boolean
  itemTool?: ItemTool
  pluginTool?: HostTool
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
export interface TerminalLimitSession { session:string; source:string; turn:string; automatic?:boolean }
export interface TerminalRequest extends AgentScope {
  args: string[]
  trackUsage?: boolean
  resumeLimit?: TerminalLimitSession
}
export interface TerminalProgram {
  handoff?: (target:AgentAccount, current:()=>boolean, automatic?:boolean) => Promise<TerminalLimitSession | undefined>
  command: string
  args: string[]
  env: NodeJS.ProcessEnv
  close?: () => Awaitable<unknown>
}

// A non-managed CLI may only support terminal launches. The host checks each
// optional capability before exposing an action or starting background work.
export interface AgentAdapter {
  /** Confirms a task-scoped host tool before the native user turn starts. */
  pluginTools?: boolean
  /** Supports per-turn project manager instructions and scoped MCP registration. */
  managerTools?: boolean
  permissionModes: readonly string[]
  detect(input: DetectRequest): Awaitable<Detection>
  prepare(input: PrepareRequest): Promise<Detection>
  run(task: AgentTask): Promise<void>
  login?(input: LoginRequest): Promise<void | Detection>
  inspectNative?(input: NativeRequest): Promise<LoginState>
  hasStagedLogin?(input: {source: string}): Promise<boolean>
  subscription?(input: SubscriptionRequest): Promise<Subscription | null>
  options?(input: AccountRequest): Promise<AgentOptions>
  resetCredits?(input: ResetRequest): Promise<import('../../shared/contracts/accounts.mts').CodexResetResult>
  quota?(input: QuotaRequest): Awaitable<QuotaBundle | null | undefined>
  composerActions?(scope: AgentScope): Promise<ComposerActions>
  followupSuggestion?(input: FollowupRequest): Promise<string | null>
  answerPeerQuestion?(input: FollowupRequest): Promise<string | null>
  terminal?(input: TerminalRequest): Promise<TerminalProgram>
  slashInfo?(scope: AgentScope, input: {name: string}): Promise<{title: string; lines: string[]}>
  forkChat?(scope: AgentScope, input: ForkRequest): Promise<{threadId: string; discard(): Promise<unknown>}>
  threadGoal?(scope: GoalRequest): Promise<{threadId: string | null; goal: ThreadGoal | null}>
}
export type AgentAdapters = Record<string, AgentAdapter>
