import { agentsById } from './agent-catalog.mjs'

export const agentActorId = provider => 'agent:' + provider

// A provider has one execution identity in each ordinary conversation. Bots and
// groups retain their own member records and their original foreign keys.
export function agentActor(db, provider, requestedId, requestedAccount) {
  const agent = Object.hasOwn(agentsById, provider) && agentsById[provider]
  if (!agent || (requestedId != null && requestedId !== agentActorId(provider)))
    throw new Error('所选智能体不属于当前会话。')
  const account = db.get('SELECT id FROM accounts WHERE provider=? AND identity=?', provider, 'native:' + provider)
  if (requestedAccount != null && requestedAccount !== account?.id)
    throw new Error('普通聊天使用此智能体的本机默认账号。')
  return { id:agentActorId(provider), provider, accountId:account?.id || null, name:agent.label,
    ordinary:true, model:'', effort:'', cwd:'', archived:false }
}

export const composerTable = actor => actor.ordinary ? 'agent_composer_settings' : 'composer_settings'
export const forkContextTable = actor => actor.ordinary ? 'agent_fork_context' : 'fork_member_context'
export const goalTable = actor => actor.ordinary ? 'agent_pending_goals' : 'pending_chat_goals'
