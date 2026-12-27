import type { MessageQueue, WorkspaceResources } from './workspace-resources.mts'
import type { BotItems } from './bot-items.mts'
import type { ItemCommentInput } from './bot-item-types.mts'

type ItemTurnContext = Pick<WorkspaceResources, 'db'> & Pick<MessageQueue, 'enqueueMessage'> & {
  botProfiles: {items: Pick<BotItems, 'row' | 'comment'>}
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
  if (!task) return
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
}
