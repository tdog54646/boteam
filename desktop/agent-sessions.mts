import { accountProvider, isProfileProvider } from '../shared/provider-accounts.mts'
import { selectedAccount } from './provider-accounts.mts'
import type { Database } from './database.mts'
import { agentsById } from '../shared/agent-catalog.mts'

export const agentActorId = (provider: string) => 'agent:' + provider

// A provider has one execution identity in each ordinary conversation. Bots and
// groups retain their own member records and their original foreign keys.
export function agentActor(db: Database, provider: string, requestedId?: string | null, requestedAccount?: string | null, chatId?:string | null) {
  const agent = Object.hasOwn(agentsById, provider) && agentsById[provider]
  if (!agent || (requestedId != null && requestedId !== agentActorId(provider)))
    throw new Error('所选智能体不属于当前会话。')
  // Data-directory profiles own their native conversation store. Existing
  // sessions follow their owner until that profile is explicitly removed.
  const owner = chatId && isProfileProvider(accountProvider(provider)) ? db.get<{id:string}>(`SELECT a.id FROM threads t
    JOIN accounts a ON a.id=t.accountId WHERE t.chatId=? AND t.botId=? AND a.provider IN (?,?)`,
    chatId,agentActorId(provider),provider,accountProvider(provider)) : undefined
  const account = owner ?? selectedAccount(db,provider) ?? db.get<{id:string}>('SELECT id FROM accounts WHERE provider=? AND identity=?', provider, 'native:' + provider)
  if (requestedAccount != null && requestedAccount !== account?.id)
    throw new Error('普通聊天使用所选账户或本机默认账号，请刷新后重试。')
  return { id:agentActorId(provider), provider, accountId:account?.id || null, name:agent.label,
    ordinary:true as const, model:'', effort:'', cwd:'', archived:false as const }
}

export const composerTable = (actor: { ordinary?: boolean }) => actor.ordinary ? 'agent_composer_settings' : 'composer_settings'
export const forkContextTable = (actor: { ordinary?: boolean }) => actor.ordinary ? 'agent_fork_context' : 'fork_member_context'
export const goalTable = (actor: { ordinary?: boolean }) => actor.ordinary ? 'agent_pending_goals' : 'pending_chat_goals'
