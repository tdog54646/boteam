import type { Manager } from './context.mts'
import { runItems } from './delivery.mts'

export function deliveryScope(ctx:Manager,runId?:string) {
  const {db}=ctx.ws
  const runs=db.all<{id:string}>(`SELECT id FROM orchestration_runs
    WHERE rootId=? AND chatId=? AND actorId=? AND binding=? AND (? IS NULL OR id=?) ORDER BY rowid`,
    ctx.rootId,ctx.chatId,ctx.actorId,ctx.binding,runId ?? null,runId ?? null)
  const itemIds=new Set(runs.flatMap(r=>runItems(db,r.id,ctx.actorId,ctx.chatId)))
  if (!runId) {
    if (ctx.itemScope) itemIds.add(ctx.itemScope)
    const local=goalFor(ctx)
    if (local) itemIds.add(local.itemId)
    // A new item is itself a commitment. No Run, dispatch or PR is
    // required. Keep historical items outside an unrelated new request.
    for (const {id} of db.all<{id:string}>(`SELECT DISTINCT i.id FROM collaboration_turns c
      JOIN bot_item_events e ON e.taskId=c.taskId AND e.actor='bot' AND e.kind IN ('created','linked')
      JOIN bot_items i ON i.id=e.itemId AND i.botId=c.actorId
      WHERE c.rootId=? AND c.actorId=? AND i.chatId=? AND (e.kind='created' OR EXISTS(
        SELECT 1 FROM bot_item_links l LEFT JOIN bot_item_pr_purposes p ON p.itemId=l.itemId AND p.ref=l.ref
        WHERE l.itemId=i.id AND l.kind='pr' AND p.purpose IS NOT 'reference'))`,ctx.rootId,ctx.actorId,ctx.chatId))
      itemIds.add(id)
    for (const {id} of db.all<{id:string}>(`SELECT DISTINCT w.itemId AS id FROM orchestration_pr_watches w
      JOIN worker_batches b ON b.id=w.batchId JOIN bot_items i ON i.id=w.itemId AND i.botId=b.actorId AND i.chatId=b.chatId
      WHERE b.actorId=? AND b.chatId=? AND b.binding=? AND b.rootId=?`,ctx.actorId,ctx.chatId,ctx.binding,ctx.rootId))
      itemIds.add(id)
  }
  return {runs,itemIds}
}

export function goalFor(ctx:Manager) {
  return ctx.ws.db.get<{goalId:string;itemId:string;receiving:number}>(`SELECT h.goalId,
    CASE WHEN m.sender=? THEN h.sourceItem ELSE h.recipientItem END AS itemId,m.recipient=? AS receiving
    FROM orchestration_handoffs h JOIN orchestration_messages m ON m.id=h.messageId
    JOIN bot_items i ON i.id=CASE WHEN m.sender=? THEN h.sourceItem ELSE h.recipientItem END
    WHERE m.rootId=? AND i.botId=? AND i.chatId=? AND (m.sender=? AND h.binding=? OR m.recipient=? AND m.targetBinding=?)
    ORDER BY h.rowid DESC LIMIT 1`,ctx.actorId,ctx.actorId,ctx.actorId,ctx.rootId,ctx.actorId,ctx.chatId,
    ctx.actorId,ctx.binding,ctx.actorId,ctx.binding)
}
