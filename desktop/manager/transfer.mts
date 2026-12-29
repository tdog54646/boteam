import type { Database } from '../database.mts'
import { accountBinding, hash } from './version.mts'

export const maxHandoffs=2

// The host can advance an item version when it publishes the final comment.
// Bind immutable report fields separately from the current version join.
export const reportSeal=(messageId:string,sourceId:string,evidenceVersion:string,conclusion:string)=>
  hash([messageId,sourceId,evidenceVersion,conclusion])

// A local item may outlive either bot or be imported without its original
// request. That history is useful, but it cannot authorize a current receipt.
export function boundTransfer(db:Database,messageId:string|null) {
  if (!messageId) return false
  const row=db.get<{source:string;target:string;binding:string;targetBinding:string;
    sourceId:string|null;evidenceVersion:string;conclusion:string;seal:string|null}>(`
    SELECT a.accountId AS source,b.accountId AS target,h.binding,m.targetBinding,
      p.sourceId,p.evidenceVersion,p.conclusion,p.seal
    FROM orchestration_handoffs h JOIN orchestration_messages m ON m.id=h.messageId
    JOIN bot_items s ON s.id=h.sourceItem AND s.botId=m.sender
    JOIN bot_items i ON i.id=h.recipientItem AND i.botId=m.recipient
    LEFT JOIN orchestration_handoff_reports p ON p.messageId=m.id AND p.version=i.version
    JOIN bots a ON a.id=s.botId AND a.archived=0 JOIN bots b ON b.id=i.botId AND b.archived=0
    JOIN members sa ON sa.chatId=s.chatId AND sa.botId=a.id
    JOIN members sb ON sb.chatId=i.chatId AND sb.botId=b.id
    WHERE m.id=? AND h.accepted=1 AND m.type='handoff'`,messageId)
  if (!row || !row.source || !row.target) return false
  if (row.sourceId && row.seal!==reportSeal(messageId,row.sourceId,row.evidenceVersion,row.conclusion)) return false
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

// Worker identities and consultation turns are transient. Trace their actual
// invitation (or a later item comment) instead of comparing display names.
export function withdrawn(db:Database,taskId:string,itemId?:string) {
  if (db.get('SELECT 1 FROM orchestration_withdrawn_turns WHERE taskId=?',taskId)) return true
  return !!db.get(`WITH RECURSIVE lineage(id) AS (
      SELECT ? UNION SELECT c.parentTaskId FROM collaboration_turns c JOIN lineage l ON c.taskId=l.id
        WHERE c.parentTaskId IS NOT NULL)
    SELECT 1 FROM orchestration_handoffs h JOIN orchestration_handoffs upstream
        ON upstream.goalId=h.goalId AND upstream.rowid<=h.rowid
      JOIN bot_items s ON s.id=upstream.sourceItem
    WHERE s.status IN ('done','canceled') AND (h.recipientItem=?
      OR h.messageId IN (SELECT id FROM orchestration_messages WHERE targetId IN lineage)
      OR h.recipientItem IN (SELECT chatItemId FROM tasks WHERE id IN lineage AND chatItemId IS NOT NULL))`,
    taskId,itemId ?? null)
}

// Close only the transferred branch. Other group participants, the original
// owner's Run and historical evidence all survive. Reopening permits a new
// comment but never revives a queued attempt or a previously approved wait.
export function withdrawTransfers(db:Database,source:string) {
  if (!db.get("SELECT 1 FROM sqlite_master WHERE name='orchestration_withdrawn_turns'") ||
      !db.get('SELECT 1 FROM orchestration_handoffs WHERE sourceItem=?',source)) return []
  const turns=db.all<{id:string}>(`WITH RECURSIVE downstream AS (
      SELECT h.recipientItem AS item,m.targetId FROM orchestration_handoffs a
        JOIN orchestration_handoffs h ON h.goalId=a.goalId AND h.rowid>=a.rowid
        LEFT JOIN orchestration_messages m ON m.id=h.messageId WHERE a.sourceItem=?),
    branch(id) AS (
      SELECT targetId FROM downstream
      UNION SELECT id FROM tasks WHERE chatItemId IN (SELECT item FROM downstream)
      UNION SELECT b.parentTaskId FROM orchestration_pr_watches w JOIN worker_batches b ON b.id=w.batchId
        WHERE w.itemId IN (SELECT item FROM downstream) AND w.event IS NULL
      UNION SELECT b.parentTaskId FROM bot_item_links l JOIN worker_jobs j ON j.id=l.ref
        JOIN worker_batches b ON b.id=j.batchId WHERE l.itemId IN (SELECT item FROM downstream)
          AND l.kind='dispatch' AND b.state IN ('waiting','active','returning')
      UNION SELECT c.taskId FROM collaboration_turns c JOIN branch p ON p.id=c.parentTaskId)
    SELECT id FROM branch WHERE id IS NOT NULL`,source)
  if (!turns.length) return []
  const ids=JSON.stringify(turns.map(t=>t.id))
  const live=db.all<{taskId:string}>(`INSERT OR IGNORE INTO orchestration_withdrawn_turns
    SELECT id FROM tasks WHERE id IN (SELECT value FROM json_each(?))
      AND status IN ('queued','running','approval','waiting_parent','quota') RETURNING taskId`,ids)
  const stopped=db.all<{id:string}>(`UPDATE worker_batches SET state='cancelled'
    WHERE parentTaskId IN (SELECT value FROM json_each(?)) AND state IN ('waiting','active','returning') RETURNING id`,ids)
  const batches=JSON.stringify(stopped.map(b=>b.id))
  db.run(`UPDATE orchestration_pr_watches SET event='revoked' WHERE event IS NULL
    AND batchId IN (SELECT value FROM json_each(?))`,batches)
  db.run(`UPDATE worker_jobs SET state='cancelled',activeTaskId=NULL WHERE batchId IN (SELECT value FROM json_each(?))
    AND state NOT IN ('succeeded','failed','blocked','cancelled')`,batches)
  for (const table of ['bot_delegations','group_reviews'])
    db.run(`UPDATE ${table} SET stopped=1 WHERE parentTaskId IN (SELECT value FROM json_each(?)) AND resumeTaskId IS NULL`,ids)
  return live.map(t=>t.taskId)
}
