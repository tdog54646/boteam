// The app-server protocol is separate from both the CLI's profile files and
// the events sent to BoTeam. Request names determine the exact reply shape.
import type { CodexActivityItem } from './chat-activity.mts'
import type { AgentQuestion, ThreadGoal } from './types.mts'
import type { TokenBreakdown } from './usage.mts'

type ApprovalPolicy = string | Record<string, unknown>
export interface CodexConfig {
  model_provider?: string
  model?: string
  model_reasoning_effort?: string
  cli_auth_credentials_store?: string
  forced_login_method?: string
  chatgpt_base_url?: string
  openai_base_url?: string
  model_providers?: Record<string, unknown>
  mcp_servers?: Record<string, unknown>
  sandbox_mode?: string
  approval_policy?: ApprovalPolicy
  approvals_reviewer?: string
  sandbox_workspace_write?: Record<string, unknown>
}

export interface CodexHints {
  external?: boolean
  systemDefault?: boolean
  subscriptionTransport?: boolean
  model?: string
  provider?: string
  store?: string
  effort?: string
  nativePolicy?: {sandbox: string; approvalPolicy: ApprovalPolicy; approvalsReviewer: string}
  workspaceSandbox?: Record<string, unknown>
}

interface RateWindow {
  windowDurationMins?: number
  usedPercent: number
  resetsAt?: number | null
}
interface RateLimits {
  limitId?: string
  primary?: RateWindow
  secondary?: RateWindow
  planType?: string
}
export interface CodexLimits {
  rateLimitResetCredits?: {availableCount?: number; credits?: {
    id?: string; status?: string; resetType?: string; expiresAt?: number | null
  }[] | null} | null
  accountId?: string
  rateLimits?: RateLimits
  rateLimitsByLimitId?: Record<string, RateLimits>
}
interface Account {
  type: string
  email?: string
  planType?: string
}
interface Model {
  model: string
  hidden?: boolean
  isDefault?: boolean
  displayName?: string
  supportedReasoningEfforts?: {reasoningEffort: string}[]
  defaultReasoningEffort?: string
}
interface McpStatus {
  name: string
  runtimeStatus?: string
  authStatus?: string
  tools?: Record<string, unknown>
  toolsError?: string
}
interface ExtensionInfo {
  name: string
  enabled: boolean
  interface?: {displayName?: string; shortDescription?: string}
}
interface Skill extends ExtensionInfo {
  path: string
  pluginId?: string
  description?: string
  shortDescription?: string
}
interface Plugin extends ExtensionInfo {
  id: string
  installed: boolean
  disabledReason?: string
  availability?: string
}
export interface CodexExtensionInput {type: 'skill' | 'mention'; name: string; path: string}
type TurnInput = CodexExtensionInput | {type: 'text'; text: string; text_elements: object[]} | {type: 'localImage'; path: string}
export interface CollaborationMode {
  mode: 'plan' | 'default'
  settings: {model: string; reasoning_effort: string | null; developer_instructions: null}
}
export interface CodexItem extends CodexActivityItem {
  id: string
  status?: string
  phase?: string
  review?: string
  text?: string
  content?: {type: string; text?: string}[]
  error?: unknown
  exitCode?: number
  path?: string
  name?: string
  server?: string
  command?: string
  aggregatedOutput?: string
  changes?: (string | {path?: string; diff?: string; kind?: string | {type: string}} | null)[]
  senderThreadId?: string
  model?: string
  reasoningEffort?: string
}
interface TurnError {
  message?: string
  additionalDetails?: string
  codexErrorInfo?: unknown
}
interface Turn {
  id: string
  status: string
  items?: CodexItem[]
  error?: TurnError
}
export interface CodexThread {
  id: string
  name?: string
  cwd?: string
  path?: string
  modelProvider?: string
  ephemeral?: boolean
  forkedFromId?: string | null
  parentThreadId?: string
  agentNickname?: string
  agentRole?: string
  source?: {subAgent?: {thread_spawn?: {parent_thread_id?: string}}}
  turns?: Turn[]
}
interface ThreadOptions {
  developerInstructions?: string
  cwd: string
  modelProvider: string
  sandbox: string
  approvalPolicy: ApprovalPolicy
  approvalsReviewer?: string
  model?: string
  config?: Record<string, unknown>
}
export interface CodexSession {
  thread: CodexThread
  model: string
  modelProvider: string
  reasoningEffort?: string | null
  sandbox: {type: string; networkAccess?: boolean}
  approvalPolicy: ApprovalPolicy
  approvalsReviewer?: string
  disabledPluginIds?: string[]
  collaborationMode?: {mode?: string}
}
export interface CodexGoal extends ThreadGoal {threadId: string}

interface ThreadId {threadId: string}
interface Pagination {limit: number; cursor?: string}
interface Page<T> {data: T[]; nextCursor?: string | null}
type Empty = Record<string, never>
interface RpcMethods {
  initialize: [
    {clientInfo: {name: string; title: string; version: string}; capabilities: {experimentalApi: boolean}},
    unknown,
  ]
  'account/login/start': [
    {type: 'chatgpt'} | {type: 'chatgptAuthTokens'; accessToken: string; chatgptAccountId: string; chatgptPlanType?: string},
    {authUrl?: string; loginId?: string},
  ]
  'account/read': [{refreshToken: boolean}, {account?: Account | null; requiresOpenaiAuth?: boolean}]
  'account/rateLimits/read': [Empty, CodexLimits]
  'account/rateLimitResetCredit/consume': [
    {idempotencyKey: string; creditId?: string},
    {outcome: 'reset' | 'alreadyRedeemed' | 'noCredit' | 'nothingToReset'},
  ]
  'config/read': [{cwd: string; includeLayers: boolean}, {config: CodexConfig}]
  'configRequirements/read': [Empty, {requirements?: {allowedApprovalsReviewers?: string[]; allowedApprovalPolicies?: string[]}}]
  'experimentalFeature/list': [ThreadId & Pagination, Page<{name: string; enabled: boolean; stage: string}>]
  'collaborationMode/list': [Empty, {data: {mode: string}[]}]
  'model/list': [Pagination, Page<Model>]
  'mcpServerStatus/list': [ThreadId & Pagination & {detail: 'toolsAndAuthOnly'}, Page<McpStatus>]
  'skills/list': [{cwds: string[]; forceReload: boolean}, {data: {cwd: string; skills: Skill[]}[]}]
  'plugin/installed': [{cwds: string[]}, {marketplaces: {plugins: Plugin[]}[]}]
  'app/installed': [ThreadId & {forceRefresh: boolean}, {apps: {id: string; enabled: boolean; callable: boolean; runtimeName?: string}[]}]
  'thread/start': [ThreadOptions & {ephemeral?: boolean}, CodexSession]
  'thread/resume': [ThreadOptions & ThreadId & {path?: string; baseInstructions?: string}, CodexSession]
  'thread/fork': [ThreadOptions & ThreadId & {path?: string; deferGoalContinuation: boolean; excludeTurns: boolean}, CodexSession]
  'thread/read': [ThreadId & {includeTurns: boolean}, {thread: CodexThread}]
  'thread/turns/list': [ThreadId & {itemsView: 'full'; sortDirection: 'desc'; limit: number}, Page<Turn>]
  'thread/archive': [ThreadId, unknown]
  'thread/unarchive': [ThreadId, {thread: CodexThread}]
  'thread/compact/start': [ThreadId, unknown]
  'thread/goal/get': [ThreadId, {goal: CodexGoal | null}]
  'thread/goal/set': [
    ThreadId & {origin: 'user' | 'automatic'; objective?: string; status?: string; tokenBudget?: number | null},
    {goal: CodexGoal | null},
  ]
  'thread/goal/clear': [ThreadId & {origin: 'user'}, {cleared: boolean}]
  'thread/settings/update': [ThreadId & {collaborationMode: CollaborationMode}, unknown]
  'thread/sample': [
    ThreadId & {expectedTurnId: string; prompt: string; disableMcp: boolean; model?: string; effort: string;
      threadSource: string; turnTrigger: string; responsesapiClientMetadata: {generation_trigger: string}},
    {sourceTurnId: string; text: string},
  ]
  'review/start': [
    ThreadId & {delivery: 'inline'; target: {type: 'custom'; instructions: string} | {type: 'uncommittedChanges'}},
    {reviewThreadId: string; turn: Turn},
  ]
  'turn/steer': [ThreadId & {expectedTurnId:string; clientUserMessageId:string; input:TurnInput[]}, {turnId:string}]
  'turn/start': [ThreadId & {model?: string; effort?: string; collaborationMode?: CollaborationMode; input: TurnInput[]}, {turn: Turn}]
}

export type CodexMethod = keyof RpcMethods
export type CodexParams<M extends CodexMethod> = RpcMethods[M][0]
export type CodexReply<M extends CodexMethod> = RpcMethods[M][1]

export interface CodexPermissions {
  network?: {enabled?: boolean}
  fileSystem?: {
    read?: string[]
    write?: string[]
    entries?: {path?: {path?: string; pattern?: string; value?: {kind?: string}}; access?: string}[]
  }
}

// Server requests (with an ID) and notifications share a single ordered queue.
export interface CodexEventParams extends CodexLimits {
  loginId?: string
  success?: boolean
  threadId?: string
  turnId?: string
  itemId?: string
  thread?: CodexThread
  threadName?: string
  goal?: CodexGoal | null
  turn?: Turn
  item?: CodexItem
  tokenUsage?: {last?: TokenBreakdown; total?: TokenBreakdown; modelContextWindow?: number}
  toModel?: string
  delta?: string
  error?: TurnError
  willRetry?: boolean
  review?: {status?: string}
  questions?: AgentQuestion[]
  permissions?: CodexPermissions
  command?: string
  cwd?: string
  grantRoot?: string
  networkApprovalContext?: {host?: string}
}
export interface CodexMessage {
  method: string
  id?: number | string
  params: CodexEventParams
}
export interface CodexError extends Error {
  code?: string
  authExpired?: boolean
  rpcCode?: number
  unavailableThreadId?: string
  writerThreadId?: string
  mcpConfigUnsupported?: boolean
  goalsDisabled?: boolean
}
