// Native stream-json and matching session JSONL fields. The control replies
// are correlated by request ID before the corresponding payload is consumed.
import type { RateLimitResponse } from '../../services/claude-gateway/rate-limits.mts'
import type { NativeCommand } from './native-slash.mts'
import type { ClaudeAuthStatus, ClaudeStreamFrame } from '../../services/claude-gateway/protocol.mts'
export type { Usage as ClaudeUsage } from '../../services/claude-gateway/protocol.mts'

export interface ClaudeSettings {
  model?: string
  env?: Record<string, unknown>
  apiKeyHelper?: unknown
  enabledPlugins?: Record<string, unknown>
}

export interface ClaudeAccount extends ClaudeAuthStatus {
  missing?: boolean
  failed?: boolean
}

export interface ClaudeModel {
  value: string
  resolvedModel?: string
  supportsEffort?: boolean
  supportedEffortLevels?: string[]
  displayName?: string
}

export interface ClaudeInit {
  account?: ClaudeAccount
  commands?: NativeCommand[]
  models?: ClaudeModel[]
}

interface McpServer {
  name: string
  status: string
  tools?: {name: string}[]
}
export interface ClaudeControl {
  initialize: {reply: ClaudeInit}
  get_settings: {reply: {applied?: {model?: string; effort?: string}}}
  get_usage: {skip_behaviors: boolean; reply: RateLimitResponse}
  get_context_usage: {detail: 'summary'; reply: {totalTokens?: number; rawMaxTokens?: number; maxTokens?: number; model?: string}}
  set_permission_mode: {mode: string; reply: {mode?: string}}
  set_model: {model: string; reply: unknown}
  mcp_status: {reply: {mcpServers?: McpServer[]}}
  mcp_set_servers: {servers: Record<string, object>; reply: {errors?: Record<string, unknown>}}
  generate_session_title: {description: string; persist: boolean; reply: {title?: string}}
}
export type ClaudeRequest<K extends keyof ClaudeControl> = {subtype: K} & Omit<ClaudeControl[K], 'reply'>

interface ModelUsage {
  inputTokens?: number
  outputTokens?: number
  cacheReadInputTokens?: number
  cacheCreationInputTokens?: number
}
interface ClaudeToolInput {
  command?: string
  description?: string
  subagent_type?: string
  run_in_background?: boolean
  prompt?: string
  model?: string
  effort?: string
  file_path?: string
  offset?: number
  notebook_path?: string
  path?: string
  pattern?: string
  url?: string
  query?: string
  skill?: string
}
export interface ClaudeApproval {
  subtype?: string
  tool_name?: string
  agent_id?: string
  input?: ClaudeToolInput
}
export interface ClaudeToolUse {
  type: 'tool_use'
  name: string
  id?: string
  input?: ClaudeToolInput
}
export type ClaudeBlock = ClaudeToolUse
  | {type: 'text'; text: string}
  | {type: 'tool_result'; tool_use_id: string; is_error?: boolean}
  | {type: 'image' | 'document' | 'thinking' | 'redacted_thinking'}

interface RateLimitInfo {
  rateLimitType?: string
  overageStatus?: string
  isUsingOverage?: boolean
  overageInUse?: boolean
  status?: string
  resetsAt?: number
}

export interface ClaudeFrame extends ClaudeStreamFrame<ClaudeBlock> {
  uuid?: string
  session_id?: string
  isMeta?: boolean
  isSynthetic?: boolean
  isReplay?: boolean
  origin?: unknown
  request_id?: string
  request?: ClaudeApproval
  rate_limit_info?: RateLimitInfo
  api_error?: string
  api_error_params?: {rate_limit_info?: RateLimitInfo}
  error?: string
  api_error_status?: number
  modelUsage?: Record<string, ModelUsage>
  duration_api_ms?: number
  duration_ms?: number
  total_cost_usd?: number
  num_turns?: number
  // Dispatch and completion notifications can arrive after the parent turn.
  agent_id?: string
  ambient?: boolean
  task_id?: string
  task_type?: string
  tool_use_id?: string
  run_id?: string
  spawn_depth?: number
  is_backgrounded?: boolean
  description?: string
  subagent_type?: string
  prompt?: string
  patch?: {is_backgrounded?: boolean}
  status?: string
  tool_use_result?: {
    agentId?: string
    status?: string
    resolvedModel?: string
    prompt?: string
    content?: string | ClaudeBlock[]
  }
}

// Persisted sidechains may use plain strings for content, unlike stream-json.
export interface ClaudeSidechain extends Pick<ClaudeFrame, 'type' | 'uuid' | 'error' | 'isMeta' | 'isSynthetic' | 'isReplay' | 'origin'> {
  sessionId?: string
  agentId?: string
  isSidechain?: boolean
  message?: {role?: string; content?: string | ClaudeBlock[]}
}
