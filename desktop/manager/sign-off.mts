import { active, authority, type Manager } from './context.mts'
import { goalFor } from './scope.mts'

// Distinct from authority(): a return after a transfer is allowed to
// inspect the previous owner's own evidence but never to schedule work.
export function signOff(ctx:Manager) {
  if (ctx.role!=='summary') return authority(ctx)
  const chain=active(ctx)
  if (!chain.proactive || chain.policy.blocked || chain.kind!=='return' || chain.ownerId===ctx.actorId ||
      !ctx.ws.db.get(`SELECT 1 FROM orchestration_messages m JOIN collaboration_turns c ON c.parentTaskId=m.sourceId
        AND c.rootId=m.rootId WHERE c.taskId=? AND m.sender=? AND m.type='handoff'`,ctx.attempt.task.id,ctx.actorId))
    throw new Error('没有本次移交的验收权限。')
  const goal=goalFor(ctx)
  if (goal?.receiving) throw new Error('请核对本次移交的授权。')
  return chain
}
