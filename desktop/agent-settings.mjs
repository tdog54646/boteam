import { agentCatalog, agentsById } from './agent-catalog.mjs'

const settingsKey = 'local-agent-settings'
const invalid = () => new Error('智能体设置无效，请重新选择。')
const modes = ['chat', 'terminal']
const permissions = ['ask', 'auto', 'full', 'native']
const withoutAuto = agentCatalog.filter(agent => {
  const choices = [...agent.chatPermissions, ...agent.terminalPermissions]
  return choices.some(mode => mode !== 'native') && !choices.includes('auto')
})

export function sharedFallback(settings) {
  const choices = new Set(withoutAuto.map(agent => settings.agents[agent.id]?.permission || settings.permission))
  return choices.size === 1 ? [...choices][0] : 'mixed'
}

export function readAgentSettings(db) {
  const saved = db.get('SELECT value FROM settings WHERE key=?', settingsKey)
  return { openMode: 'chat', permission: 'full', autoFallback: 'native', defaultAgent: null, agents: {}, ...JSON.parse(saved?.value || '{}') }
}

export function saveAgentSettings(db, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw invalid()
  const { provider, ...fields } = patch
  if (provider !== undefined && (typeof provider !== 'string' || !Object.hasOwn(agentsById, provider))) throw invalid()
  const agent = agentsById[provider]
  return db.transaction(() => {
    const settings = readAgentSettings(db)
    const previousPermission = settings.permission
    const target = agent ? { ...settings.agents[provider] } : settings
    for (const [key, value] of Object.entries(fields)) {
      if (agent && value === null && ['openMode','permission'].includes(key)) { delete target[key]; continue }
      switch (key) {
        case 'openMode':
          if (!modes.includes(value) || agent && !agent.chat && value === 'chat') throw invalid()
          break
        case 'permission': {
          const supported = agent ? [...agent.chatPermissions, ...agent.terminalPermissions] : permissions
          if (!supported.includes(value)) throw invalid()
          break
        }
        case 'enabled':
          if (!agent || typeof value !== 'boolean') throw invalid()
          break
        case 'autoContinueUsageLimits':
          if (agent || typeof value!=='boolean') throw invalid()
          break
        case 'autoFallback':
          if (agent || !['native','full'].includes(value)) throw invalid()
          break
        case 'defaultAgent':
          if (agent || value !== null && (typeof value !== 'string' || !Object.hasOwn(agentsById,value) || settings.agents[value]?.enabled === false)) throw invalid()
          break
        default: throw invalid()
      }
      target[key] = value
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
      if (Object.keys(target).length) settings.agents[provider] = target
      else delete settings.agents[provider]
      if (target.enabled === false && settings.defaultAgent === provider) settings.defaultAgent = null
    }
    db.run('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)', settingsKey, JSON.stringify(settings))
    return settings
  })
}

export function surfacePermission(agent, settings, surface) {
  const choice = settings.agents[agent.id]?.permission || settings.permission
  const choices = surface === 'chat' ? agent.chatPermissions : agent.terminalPermissions
  if (choices.includes(choice)) return choice
  return surface === 'chat' && choices.includes('ask') ? 'ask' : 'native'
}

const composerModes = {
  codex: { ask:'ask', auto:'auto-review', full:'full', native:'native' },
  claude: { ask:'default', auto:'auto', full:'full', native:'native', 'accept-edits':'edits' },
  antigravity: { ask:'default', full:'full', native:'native', 'accept-edits':'edits' },
}
export function chatPermission(provider, settings, adapter) {
  const agent = agentsById[provider]
  if (!agent?.chat) return 'default'
  const choice = surfacePermission(agent, settings, 'chat')
  const mode = composerModes[provider]?.[choice] ?? choice
  return adapter?.permissionModes?.includes(mode) ? mode : 'default'
}

export function openAgentMode(provider, settings) {
  return agentsById[provider]?.chat === false ? 'terminal' : settings?.agents?.[provider]?.openMode || settings?.openMode || 'chat'
}
