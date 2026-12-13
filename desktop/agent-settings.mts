import { z } from 'zod'
import { storedJson } from '../shared/guards.mts'
import type { Database } from './database.mts'
import type { AgentPreferences, AgentSettings } from '../shared/renderer-models.mts'
import { agentsById } from '../shared/agent-catalog.mts'
import { defaultPermissions, withoutAuto, type SettingsPatch } from '../shared/agent-preferences.mts'

const settingsKey = 'local-agent-settings'
const invalid = () => new Error('智能体设置无效，请重新选择。')
const modes = z.enum(['chat','terminal'])
const fallback = z.enum(['native','full'])
const providerSettings = z.object({
  openMode: modes.optional(), permission: z.string().optional(), enabled: z.boolean().optional(),
})
const preferences = z.object({
  openMode: modes.default('chat'),
  permission: z.enum(defaultPermissions).default('full'),
  autoFallback: fallback.default('native'),
  autoContinueUsageLimits: z.boolean().optional(),
  defaultAgent: z.string().nullable().default(null),
  agents: z.record(z.string(),providerSettings).default({}),
}) satisfies z.ZodType<AgentSettings>

export function readAgentSettings(db: Database): AgentSettings {
  const saved = db.get<{value:string}>('SELECT value FROM settings WHERE key=?', settingsKey)
  // Preserve clean-install defaults. Damage to an existing profile cannot
  // grant access that the owner might previously have restricted.
  const input = saved ? storedJson(saved.value) : {}
  return preferences.safeParse(input).data ?? preferences.parse({permission:'ask'})
}

export function saveAgentSettings(db: Database, patch: SettingsPatch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw invalid()
  const { provider, ...fields } = patch
  if (provider !== undefined && (typeof provider !== 'string' || !Object.hasOwn(agentsById, provider))) throw invalid()
  const agent = provider != null ? agentsById[provider] : undefined
  return db.transaction(() => {
    const settings = readAgentSettings(db)
    const previousPermission = settings.permission
    const target: AgentPreferences = agent ? { ...settings.agents[agent.id] } : settings
    for (const [key, value] of Object.entries(fields)) {
      if (agent && value === null && (key === 'openMode' || key === 'permission')) {
        delete target[key]
        continue
      }
      switch (key) {
        case 'openMode':
          if (!modes.safeParse(value).success || agent && !agent.chat && value === 'chat') throw invalid()
          break
        case 'permission': {
          const supported: readonly string[] = agent ? [...agent.chatPermissions, ...agent.terminalPermissions] : defaultPermissions
          if (typeof value !== 'string' || !supported.includes(value)) throw invalid()
          break
        }
        case 'enabled':
          if (!agent || typeof value !== 'boolean') throw invalid()
          break
        case 'autoContinueUsageLimits':
          if (agent || typeof value!=='boolean') throw invalid()
          break
        case 'autoFallback':
          if (agent || !fallback.safeParse(value).success) throw invalid()
          break
        case 'defaultAgent':
          if (agent || value !== null && (typeof value !== 'string' || !Object.hasOwn(agentsById,value) || settings.agents[value]?.enabled === false)) throw invalid()
          break
        default: throw invalid()
      }
      Object.assign(target, { [key]: value })
    }
    if (!agent && fields.permission === 'auto' && previousPermission !== 'auto') {
      for (const {id} of withoutAuto) {
        const entry = settings.agents[id] ||= {}
        entry.permission ??= previousPermission
      }
    }
    if (!agent && fields.autoFallback !== undefined) {
      for (const {id} of withoutAuto) (settings.agents[id] ||= {}).permission = fields.autoFallback
    }
    if (agent) {
      if (Object.keys(target).length) settings.agents[agent.id] = target
      else delete settings.agents[agent.id]
      if (target.enabled === false && settings.defaultAgent === provider) settings.defaultAgent = null
    }
    db.run('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)', settingsKey, JSON.stringify(settings))
    return settings
  })
}
