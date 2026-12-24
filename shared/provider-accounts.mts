import { isGeminiModel } from './antigravity-quota.mts'
import { isClaudeGateway, isSystemAccount } from './auth-errors.mts'

export const subscriptionProviders = ['codex', 'claude', 'antigravity'] as const
export const profileProviders = ['opencode', 'devin'] as const
export const managedProviders = [...subscriptionProviders,...profileProviders] as const
export type ProfileProvider = typeof profileProviders[number]
export const accountProvider = (provider: string) => provider==='opencode2' ? 'opencode' : provider
export function isProfileProvider(provider:string): provider is ProfileProvider {
  return provider==='opencode' || provider==='devin'
}
export type ManagedProvider = typeof managedProviders[number]
export function isManagedProvider(provider: string): provider is ManagedProvider {
  return managedProviders.some(id => id === provider)
}

type Binding = {id:string; provider:string; identity:string; status:string}
export function savedProviderAccount(account: Binding, provider: string) {
  return account.provider === provider && isManagedProvider(provider) &&
    !isSystemAccount(account) && !isClaudeGateway(account) &&
    (!isProfileProvider(provider) || account.identity==='profile:'+account.id)
}

export function orderedAccounts<T extends Binding>(accounts: T[], provider: string, order: readonly string[] = []) {
  const saved = accounts.filter(account => savedProviderAccount(account,provider))
  const positions = new Map(order.map((id,i) => [id,i]))
  return saved.sort((a,b) => (positions.get(a.id) ?? order.length) - (positions.get(b.id) ?? order.length))
}

export const quotaFreshFor = 30 * 60_000
export function quotaScope(provider:string, model:string) {
  if (provider === 'antigravity') {
    if (isGeminiModel(model) || /^(?:(?:google\/)?gemma-|tab_)/i.test(model)) return 'gemini'
    if (/claude|gpt|opus|sonnet|haiku|anthropic|openai|^o[134](?:-|$)/i.test(model)) return 'other'
  }
  if (provider === 'claude' && /^(?:(?:[a-z]+\.)?anthropic[/.])?(?:claude-)?fable(?=$|[-\s\d[])/i.test(model)) return 'fable'
  return 'all'
}

export interface AccountCooldown {
  accountId: string
  scope: string
  until: number
  estimated: boolean
  recordedAt: number
}

export type RunningPolicy = 'ask' | 'keep' | 'restart'
export interface ActiveTerminal {
  provider: string
  accountId: string | null
  chatId: string
}

export interface ProviderAccountSettings {
  automatic: boolean
  selected: Record<string,string>
  order: Record<string,string[]>
  paused: Record<string,string[]>
  cooldowns: AccountCooldown[]
  claudeUsage: boolean
  running: Record<'claude' | 'antigravity',RunningPolicy>
  terminals?: ActiveTerminal[]
  revision: number
}

export type ProviderAccountChange =
  | {action:'select'; provider:string; accountId:string | null; terminals?: 'keep' | 'restart'}
  | {action:'running'; provider:string; mode: RunningPolicy}
  | {action:'order'; provider:string; accountIds:string[]}
  | {action:'pause'; provider:string; accountId:string; paused:boolean}
  | {action:'automatic' | 'claudeUsage'; enabled:boolean}

export interface AntigravityAccess {
  method: 'oauth-business' | 'agent-platform' | 'gemini-api-key'
  label: string
  project?: string
  location?: string
  key?: string
  useEnvironment?: boolean
}
export function cloudAccount(account?:{provider:string;identity:string}|null) {
  return !!account && account.provider==='antigravity' && account.identity.startsWith('agy-cloud:')
}
