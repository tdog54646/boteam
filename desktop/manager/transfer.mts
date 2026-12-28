import type { Database } from '../database.mts'
import { accountBinding } from './version.mts'

export const maxHandoffs=2

// A local item may outlive either bot or be imported without its original
// request. That history is useful, but it cannot authorize a current receipt.
export function boundTransfer(db:Database,messageId:string|null) {
  if (!messageId) return false
  const row=db.get<{source:string;target:string;binding:string;targetBinding:string}>(`
    SELECT a.accountId AS source,b.accountId AS target,h.binding,m.targetBinding
    FROM orchestration_handoffs h JOIN orchestration_messages m ON m.id=h.messageId
    JOIN bot_items s ON s.id=h.sourceItem AND s.botId=m.sender
    JOIN bot_items i ON i.id=h.recipientItem AND i.botId=m.recipient
    JOIN bots a ON a.id=s.botId AND a.archived=0 JOIN bots b ON b.id=i.botId AND b.archived=0
    JOIN members sa ON sa.chatId=s.chatId AND sa.botId=a.id
    JOIN members sb ON sb.chatId=i.chatId AND sb.botId=b.id
    WHERE m.id=? AND h.accepted=1 AND m.type='handoff'`,messageId)
  if (!row || !row.source || !row.target) return false
  try {
    return accountBinding(db.account(row.source))===row.binding && accountBinding(db.account(row.target))===row.targetBinding
  } catch { return false }
}

// A missed hand-back does not make a closed item dispatchable again.
// Ask on the original item only. An already settled report is immutable.
export function outstandingReport(db:Database,itemId:string) {
  const row=db.get<{id:string}>(`SELECT m.id FROM orchestration_handoffs h
    JOIN orchestration_messages m ON m.id=h.messageId JOIN collaboration_roots r ON r.id=m.rootId AND r.stopped=0
    JOIN bot_items i ON i.id=h.recipientItem AND i.status='done'
    JOIN bot_items s ON s.id=h.sourceItem AND s.status NOT IN ('done','canceled')
    WHERE h.recipientItem=? AND h.requireReport=1 AND NOT EXISTS(
      SELECT 1 FROM orchestration_handoff_reports p JOIN orchestration_handoff_results x ON x.taskId=p.sourceId
      WHERE p.messageId=m.id AND p.version=i.version)`,itemId)
  return !!row && boundTransfer(db,row.id)
}
