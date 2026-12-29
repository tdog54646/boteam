import { collaboration } from './collaboration.mts'
import { itemDelivery } from './manager/delivery.mts'
import { boundTransfer } from './manager/transfer.mts'
import type { MessageQueue, WorkspaceResources } from './workspace-resources.mts'
import type { BotItems } from './bot-items.mts'
import type { ItemCommentInput } from './bot-item-types.mts'

type ItemTurnContext = Pick<WorkspaceResources, 'db'> & Pick<MessageQueue, 'enqueueMessage'> & {
  botProfiles: {items: Pick<BotItems, 'row' | 'comment' | 'update' | 'afterWrite'>}
}

// Source messages, item activity and their native turns share one database transaction.
// The renderer supplies an item reference. Its owner and source chat come from storage.
export function sendItemComment(workspace: ItemTurnContext, {id, itemId, version, text = '', attachmentIds = [],submission,askId,plain}: ItemCommentInput) {
  const item = workspace.botProfiles.items.row(id,itemId)
  return workspace.enqueueMessage({chatId:item.chatId,recipients:[item.botId],text,attachmentIds}, {itemComment:item,itemVersion:version,itemSubmission:submission,itemAskId:askId,itemPlain:plain})
}

// Replying to an item comment also delivers the Bot's answer in that item's activity.
// A turn ending, failing, or returning text has no bearing on its acceptance criteria.
export function deliverItemCommentReply(workspace: ItemTurnContext, taskId: string) {
  const task = workspace.db.get<{ botId: string, chatItemId: string, text: string, segments: string | null, replyId: string }>(`SELECT t.botId,t.chatItemId,m.text,m.segments,m.id AS replyId
    FROM tasks t JOIN messages m ON m.taskId=t.id
    WHERE t.id=? AND t.status='done' AND t.chatItemId IS NOT NULL
      AND EXISTS (SELECT 1 FROM bot_item_events e WHERE e.itemId=t.chatItemId
        AND e.taskId=t.id AND e.kind='comment' AND e.actor='user')
      AND NOT EXISTS (SELECT 1 FROM bot_item_events e WHERE e.itemId=t.chatItemId
        AND e.taskId=t.id AND e.kind='comment' AND e.actor='bot')
    UNION ALL
    SELECT t.botId,i.id AS chatItemId,m.text,m.segments,m.id AS replyId FROM tasks t
      JOIN messages m ON m.taskId=t.id JOIN worker_dispatches w ON w.taskId=t.id AND w.role='summary'
      JOIN collaboration_turns c ON c.taskId=t.id AND c.kind='return'
      JOIN collaboration_roots r ON r.id=c.rootId AND r.ownerId=t.botId AND r.stopped=0
      JOIN collaboration_turns origin ON origin.rootId=r.id AND origin.kind='initial' AND origin.actorId=t.botId
      JOIN tasks a ON a.id=origin.taskId AND a.chatId=t.chatId
      JOIN bot_items i ON a.chatItemId=i.id AND i.chatId=t.chatId AND i.botId=t.botId
    WHERE t.id=? AND t.status='done' AND t.verifiedKey<>'' AND t.chatItemId IS NULL AND json_valid(r.policy)
      AND json_extract(r.policy,'$.itemScope')=i.id
      AND EXISTS (SELECT 1 FROM bot_item_events e WHERE e.itemId=i.id AND e.taskId=a.id AND e.kind='comment' AND e.actor='user')
      AND NOT EXISTS (SELECT 1 FROM bot_item_events e WHERE e.itemId=i.id AND e.taskId=t.id AND e.kind='comment' AND e.actor='bot')`,taskId,taskId)
  if (!task) {
    // A later, explicitly selected handoff may also finish in a normal
    // chat or a Worker summary. There need not be a user item comment.
    const receipt=workspace.db.get<{itemId:string}>(`SELECT h.recipientItem AS itemId
      FROM orchestration_handoff_reports p JOIN orchestration_handoffs h ON h.messageId=p.messageId
      JOIN orchestration_handoff_results x ON x.taskId=p.sourceId WHERE p.sourceId=?`,taskId)
    if (receipt?.itemId) notifyOriginalOwner(workspace,taskId,receipt.itemId)
    return
  }
  const segments: { phase: string, text: string }[] = task.segments ? JSON.parse(task.segments) : []
  const finalSegments = segments.filter(part => part.phase==='final_answer')
  const answer = (finalSegments?.length ? finalSegments.map(part => part.text).join('\n\n') : task.text)?.trim()
  if (!answer) return
  const updated=workspace.botProfiles.items.comment({botId:task.botId,itemId:task.chatItemId,
    taskId,actor:'bot',messageId:task.replyId,
    text:answer.length>8000 ? answer.slice(0,7970)+'…（全文见来源聊天）' : answer,requestKey:'reply:'+taskId})
  // This host acknowledgment is committed with the same turn that armed
  // the wait. Never advance past an intervening owner edit or another turn.
  if (updated.status==='waiting') workspace.db.run(`UPDATE orchestration_pr_watches SET itemVersion=?
    WHERE itemId=? AND itemVersion=? AND event IS NULL AND batchId IN (
      SELECT id FROM worker_batches WHERE parentTaskId=? AND actorId=? AND state='waiting')`,
    updated.version,updated.id,updated.version-1,taskId,task.botId)
  if (updated.status!=='done') return
  workspace.db.run(`UPDATE orchestration_handoff_reports SET version=?
    WHERE sourceId=? AND version=? AND messageId IN (
      SELECT messageId FROM orchestration_handoffs WHERE recipientItem=? AND accepted=1)`,
    updated.version,taskId,updated.version-1,updated.id)
  notifyOriginalOwner(workspace,taskId,updated.id)
}

// A verified subsequent report may reuse an active election, never extend
// its authorization. Otherwise request a fresh decision on the owner's item.
function notifyOriginalOwner({db,botProfiles:{items}}:ItemTurnContext,taskId:string,itemId:string) {
  const row=db.get<{source:string;botId:string;itemId:string;version:number;messageId:string}>(`
    SELECT m.sourceId AS source,s.botId,s.id AS itemId,s.version,m.id AS messageId
    FROM orchestration_handoffs h JOIN orchestration_messages m ON m.id=h.messageId
    JOIN collaboration_roots r ON r.id=m.rootId AND r.stopped=0
    JOIN collaboration_turns c ON c.taskId=? AND c.actorId=m.recipient
    JOIN collaboration_roots a ON a.id=c.rootId AND a.stopped=0 AND json_valid(a.policy)
    JOIN tasks t ON t.id=c.taskId AND t.botId=m.recipient AND t.status='done' AND t.verifiedKey<>''
    JOIN bot_items i ON i.id=h.recipientItem AND i.botId=t.botId AND i.chatId=t.chatId
    JOIN bot_items s ON s.id=h.sourceItem AND s.botId=m.sender
    WHERE i.id=? AND json_extract(a.policy,'$.blocked')=0
      AND (json_extract(a.policy,'$.itemScope')=i.id OR c.rootId=m.rootId OR EXISTS(
        SELECT 1 FROM orchestration_focus f WHERE f.rootId=c.rootId AND f.actorId=c.actorId
          AND f.itemId=i.id AND f.chatId=i.chatId AND f.binding=m.targetBinding))
      AND NOT EXISTS(SELECT 1 FROM json_each(a.policy,'$.excluded') WHERE value=m.sender)
      AND (EXISTS(SELECT 1 FROM orchestration_handoff_reports p JOIN orchestration_handoff_results v ON v.taskId=p.sourceId
        WHERE p.sourceId=t.id AND p.messageId=m.id AND p.version=i.version)
        OR h.requireReport=0 AND EXISTS(SELECT 1 FROM bot_item_events e
          WHERE e.itemId=i.id AND e.taskId=t.id AND e.kind='status' AND e.status='done' AND e.actor='bot'))
      AND s.status IN ('working','planned','open') AND h.accepted=1
      AND NOT EXISTS(SELECT 1 FROM bot_item_events e WHERE e.itemId=s.id AND e.actor='user' AND e.createdAt>=h.createdAt)`,taskId,itemId)
  if (!row || !boundTransfer(db,row.messageId)) return
  const parent=collaboration(db,row.source)
  const pending=db.get(`SELECT 1 FROM group_reviews WHERE parentTaskId=? AND stopped=0 AND resumeTaskId IS NULL
    UNION ALL SELECT 1 FROM bot_delegations WHERE parentTaskId=? AND stopped=0 AND resumeTaskId IS NULL`,row.source,row.source)
  if (parent?.proactive && parent.policy.manager && parent.policy.manager.deadline>Date.now()) {
    if (pending) return
    // Commit the renewed election with the authenticated, versioned
    // report. A queued or running return already owns its decision.
    if (!parent.blocked && itemDelivery(db,row.itemId,true).readyToClose) {
      const table=parent.policy.group?'group_reviews':'bot_delegations'
      const reset=db.run(`UPDATE ${table} SET resumeTaskId=NULL WHERE parentTaskId=? AND stopped=0 AND resumeTaskId IN (
        SELECT old.id FROM tasks old JOIN collaboration_turns c ON c.taskId=old.id
        WHERE c.rootId=? AND c.parentTaskId=? AND c.kind='return' AND old.status='done' AND old.verifiedKey<>''
          AND old.rowid<(SELECT rowid FROM tasks WHERE id=?))`,row.source,parent.rootId,row.source,taskId)
      if (reset.changes) {
        db.run('UPDATE collaboration_roots SET used=used+1 WHERE id=?',parent.rootId)
        return
      }
      if (db.get(`SELECT 1 FROM ${table} a JOIN tasks t ON t.id=a.resumeTaskId WHERE a.parentTaskId=?
        AND a.stopped=0 AND t.status IN ('queued','running','approval','quota','waiting_parent')`,row.source)) return
    }
  }
  items.update({botId:row.botId,itemId:row.itemId,taskId:row.source,version:row.version,status:'needs_you',
    ask:'接管结果已就绪。请原负责人核对剩余条件并决定是否签收。'})
  db.afterCommit(()=>items.afterWrite?.(row.botId))
}
