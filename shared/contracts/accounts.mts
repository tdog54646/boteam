type AccountMetadata = {
  status: 'ready' | 'login' | 'blocked' | 'missing'
  email?: string
  source?: string
  sourceKind?: string
  origin?: string
  bin?: string
  reason?: string
  plan?: string
  model?: string
  cwd?: string
  appInstalled?: boolean
  organization?: string
  loginState?: 'signed-in' | 'signed-out' | 'unknown' | 'native' | 'gateway'
  quota?: string
}

// Discovery can report configuration metadata that does not belong in a saved account view.
export type AccountFields = AccountMetadata & {
  credentialSource?: string
  managed?: boolean
}

export type AccountCandidate = AccountFields & {
  provider: string
  source: string
  candidateId: `${string}-${string}-${string}-${string}-${string}`
  cliInstalled?: boolean
  identity?: string | null
  configFound?: boolean
  requiresAuthorization?: boolean
  existingAccountId?: string
  canReuseBinding?: boolean
}

export interface Account extends AccountMetadata {
  id: string
  name?: string
  provider: string
  identity: string
  note: string
  bindingRevision: number
  gatewayUrl?: string
  // A display-only address from the current CLI. It is not a persistent binding or a paid plan.
  nativeLogin?: {email: string, expiresAt: number}
  subscription?: {key: string, email: string, plan: string, expiresAt: number}
}

export interface QuotaWindow {
  minutes: number
  remainingPercent: number
  shared?: boolean
  group?: string
  modelFamily?: string
  resetsAt?: number | null
  label?: string
}

export interface Quota {
  scope: 'account' | 'model'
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
  providerAccounts?: import('../provider-accounts.mts').ProviderAccountSettings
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

export interface DetectedAgent {
  provider: string
  bin: string | null
  teamPanes?: boolean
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

// The profileStats command also returns the effort count when an effort is present.
export type ProfileReport = Omit<ProfileStats, 'topEffort'> & {
  topEffort: {id: string, count: number, percent: number} | null
}

export type StorageUsage = {
  database: number
  attachments: number
  workspaces: number
  worktrees: number
  profiles: number
  other: number
  total: number
  cache: number
}

// Only display values and an opaque snapshot key leave the main process.
// A key identifies an offer, it does not authorize redemption.
export interface CodexResetOffer {
  state: 'offer'
  count: number
  email: string
  workspaceSuffix: string
  expiresAt?: number
  proof?: string
}
export type CodexResetResult = CodexResetOffer | {
  state: 'unavailable' | 'cancelled' | 'stale' | 'busy' | 'uncertain' |
    'reset' | 'alreadyRedeemed' | 'noCredit' | 'nothingToReset'
}
