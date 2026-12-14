export interface CatalogEntry { id: string; label: string }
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
