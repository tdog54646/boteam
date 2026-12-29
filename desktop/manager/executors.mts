import { agentActor } from '../agent-sessions.mts'
import { isReadOnlyItemRun } from '../bot-item-tool.mts'
import { nativeDispatchProviders, readOnlyMode } from '../collaboration.mts'
import { turnSettings } from '../turn-data.mts'
import { sessionFor } from '../workers/store.mts'
import { dispatchRecord } from './store.mts'
import { accountBinding, workerAccount } from '../workers/access.mts'
import { active, type Manager } from './context.mts'

// A read-only return turn may still request a write for its original
// owner. Neither a later relaxation nor a later restriction can be ignored.
export function writeScope(ctx:Manager, chain:ReturnType<typeof active>) {
  const {ws,job}=ctx
  if (chain.policy.readOnly || ctx.question) return false
  if (job) return !!sessionFor(ws.db,job.sessionId).writable && !!dispatchRecord(ws.db,job.id)?.writeApproved
  const origin=ws.db.get<{runSettings:string}>(`SELECT t.runSettings FROM collaboration_turns c JOIN tasks t ON t.id=c.taskId
    WHERE c.rootId=? AND c.actorId=? AND c.kind IN ('initial','handoff')`,chain.rootId,ctx.actorId)
  return !!origin && !isReadOnlyItemRun(turnSettings(origin.runSettings)) &&
    !isReadOnlyItemRun(ws.composer.read(ctx.chatId,ctx.attempt.task.bot))
}

// Narrow the catalog to native executors the current installation can use.
// No profile handles, login identities, gateway URLs or keys cross the MCP.
export function executors(ctx:Manager) {
  const chain=active(ctx)
  const policy=chain.policy.worker
  if (!policy || policy.disabled || chain.blocked || !ctx.job && !chain.proactive || chain.policy.reviewers?.includes(ctx.actorId)) return []
  const canWrite=!policy.readOnly && writeScope(ctx,chain)
  const owner=ctx.attempt.task.account
  const locked=ctx.job || ctx.question ? owner.provider : policy.provider
  return nativeDispatchProviders.flatMap(agent=>{
    const adapter=ctx.ws.adapters[agent]
    if (locked && locked!==agent || !adapter?.managerTools) return []
    try {
      const account=workerAccount(ctx.ws,agent===owner.provider ? owner.id : agentActor(ctx.ws.db,agent).accountId)
      const modes=adapter.permissionModes ?? []
      const readOnly=!!readOnlyMode(modes)
      const write=canWrite && (modes.includes('ask') || modes.includes('default'))
      if (account.provider!==agent || !readOnly && !write) return []
      return [{binding:accountBinding(account),info:{agent,default:agent===(locked ?? owner.provider),readOnly,
        writeWithApproval:write,requiresApproval:!locked && agent!==owner.provider}}]
    } catch { return [] }
  })
}

export function selectExecutor(ctx:Manager, requested:string|undefined, write:boolean) {
  const selected=executors(ctx).find(e=>requested ? e.info.agent===requested : e.info.default)
  if (!selected || !(write ? selected.info.writeWithApproval : selected.info.readOnly))
    throw new Error('所选执行器不可用或与当前授权冲突，请查看 agent_list。')
  return selected
}
