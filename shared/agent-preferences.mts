import type { AgentPreferences, AgentSettings } from './renderer-models.mts'
import { agentCatalog, agentsById, type AgentDescriptor } from './agent-catalog.mts'

export const agentPermissions = ['ask', 'accept-edits', 'auto', 'full', 'native'] as const
export const defaultPermissions = agentPermissions.filter(mode => mode !== 'accept-edits')

type GlobalFields = Pick<AgentSettings, 'openMode' | 'autoFallback' | 'autoContinueUsageLimits' | 'defaultAgent'>
export type AgentOverride = Pick<AgentPreferences, 'enabled'> & {
  openMode?: AgentPreferences['openMode'] | null
  permission?: string | null
}

export type SettingsPatch =
  | (Partial<GlobalFields> & {provider?: never; enabled?: never; permission?: typeof defaultPermissions[number]})
  | (AgentOverride & {provider: string; autoFallback?: never; autoContinueUsageLimits?: never; defaultAgent?: never})

export const withoutAuto = agentCatalog.filter(agent => {
  const choices = [...agent.chatPermissions, ...agent.terminalPermissions]
  return choices.some(mode => mode !== 'native') && !choices.includes('auto')
})

export function sharedFallback(settings: AgentSettings) {
  const choices = new Set(withoutAuto.map(agent => settings.agents[agent.id]?.permission || settings.permission))
  return choices.size === 1 ? [...choices][0] : 'mixed'
}

export function surfacePermission(agent: AgentDescriptor, settings: AgentSettings, surface: 'chat' | 'terminal') {
  const choice = settings.agents[agent.id]?.permission || settings.permission
  const choices = surface === 'chat' ? agent.chatPermissions : agent.terminalPermissions
  if (choices.includes(choice)) return choice
  return surface === 'chat' && choices.includes('ask') ? 'ask' : 'native'
}

const composerModes: Record<string, Record<string,string>> = {
  codex: { ask:'ask', auto:'auto-review', full:'full', native:'native' },
  claude: { ask:'default', auto:'auto', full:'full', native:'native', 'accept-edits':'edits' },
  antigravity: { ask:'default', full:'full', native:'native', 'accept-edits':'edits' },
}
export function chatPermission(provider: string, settings: AgentSettings, adapter?: {permissionModes?: readonly string[]}) {
  const agent = agentsById[provider]
  if (!agent?.chat) return 'default'
  const choice = surfacePermission(agent, settings, 'chat')
  const mode = composerModes[provider]?.[choice] ?? choice
  return adapter?.permissionModes?.includes(mode) ? mode : 'default'
}

export function openAgentMode(provider: string, settings?: AgentSettings) {
  return agentsById[provider]?.chat === false ? 'terminal' : settings?.agents?.[provider]?.openMode || settings?.openMode || 'chat'
}
