import { z } from 'zod'
import { itemStatuses } from '../../shared/bot-item-status.mts'
import { itemStaleAt } from '../../shared/workspace-deadlines.mts'
import { sameWork } from '../../shared/work-references.mts'
import { readCommitments } from '../bot-item-commitments.mts'
import { botPolicy, workReference } from '../collaboration.mts'
import { hash, type Manager } from './context.mts'
import { deliveryChecks, deliveryVerdict, itemDelivery, taskOutcome } from './delivery.mts'
import { candidatesFor, unlinkedPullRequests, unresolved } from './associations.mts'
import type { Task } from './store.mts'

const rowSchema=z.object({id:z.uuid(),origin:workReference.nullable().catch(null),number:z.number().int().positive(),status:z.enum(itemStatuses),
  updatedAt:z.number().int().nonnegative(),snoozedUntil:z.number().int().nonnegative().nullable()})

export const projectKey=(ctx:Manager,source:string,inode:string|null)=>
  hash([ctx.actorId,ctx.chatId,ctx.binding,source,inode])

export function openPrs(ctx:Manager,itemId:string) {
  return deliveryChecks(ctx.ws.db,itemId).filter(p=>p.expected?.state==='OPEN' && p.event!=='unverified' && p.pr!=='invalid')
    .map(p=>p.pr)
}

type Lookup={address:string;items:Set<string|null>;plans:Set<string>}

// Search the actor's own original request and explicitly shared terms.
// Do not probe the recipient's private links or carry their work into
// this scope. The resulting obligation is the sender's, never the child's.
function matchesItem(ctx:Manager,lookup:Lookup,record:z.output<typeof rowSchema>,delivery:ReturnType<typeof itemDelivery>) {
  const {address}=lookup
  if (lookup.items.has(record.id) || address==='item:'+record.number || record.origin && sameWork(record.origin,address)) return true
  if (delivery.pullRequests.some(({pr})=>sameWork(pr.includes(':')?pr:'pr:'+pr,address))) return true
  const contract=ctx.ws.db.get<{criteria:string}>(`SELECT k.criteria FROM orchestration_handoffs h
    JOIN orchestration_handoff_contracts k ON k.messageId=h.messageId
    JOIN orchestration_messages m ON m.id=h.messageId AND m.sender=?
    WHERE h.sourceItem=? AND h.binding=?`,ctx.actorId,record.id,ctx.binding)
  return !!contract && readCommitments(contract.criteria).some(c=>c.source==='github' && sameWork('pr:'+c.pr,address))
}

// A digest is only a hint. It contains no titles, questions, worker output,
// service payloads or cross-chat memory. It can gate an answer but cannot
// authorize a new delivery, focus for writes, or wake work.
export function activeItems(ctx:Manager,source:string,inode:string|null,limit:number,lookup?:Lookup) {
  const {ws:{db},actorId,chatId,binding}=ctx
  const days=botPolicy(db,actorId)?.itemsStale ?? 5
  const now=Date.now()
  const key=projectKey(ctx,source,inode)
  const rows=db.all(`SELECT i.id,i.number,i.status,i.updatedAt,i.snoozedUntil,
      CASE WHEN json_valid(r.policy) AND json_extract(r.policy,'$.initiator')=i.botId
        THEN coalesce(json_extract(r.policy,'$.worker.workRef'),json_extract(r.policy,'$.manager.workRef')) END AS origin
    FROM bot_items i LEFT JOIN collaboration_turns ct ON ct.taskId=i.taskId AND ct.actorId=i.botId
      LEFT JOIN collaboration_roots r ON r.id=ct.rootId AND r.chatId=i.chatId
    WHERE i.botId=? AND i.chatId=? AND i.status<>'canceled' AND coalesce(i.snoozedUntil,0)<=?
      AND (? IS NULL OR i.id=?) AND (i.id IN (
        SELECT p.itemId FROM orchestration_item_projects p JOIN tasks t ON t.id=p.sourceId
        WHERE p.projectKey IN (?,?) AND t.botId=i.botId AND t.chatId=i.chatId AND t.status='done' AND t.verifiedKey<>''
        UNION SELECT a.itemId FROM orchestration_run_items a JOIN orchestration_runs r ON r.id=a.runId
          JOIN orchestration_run_scopes s ON s.runId=r.id AND s.rootId=r.rootId
          JOIN collaboration_roots c ON c.id=r.rootId AND c.stopped=0
          WHERE r.actorId=i.botId AND r.chatId=i.chatId AND r.binding=? AND s.projectKey=?
      ) OR i.id=?)
      AND (i.status<>'done' OR EXISTS(SELECT 1 FROM orchestration_handoffs h WHERE h.sourceItem=i.id OR h.recipientItem=i.id AND h.requireReport=1)
         OR EXISTS(SELECT 1 FROM orchestration_pr_watches w WHERE w.itemId=i.id AND w.event IN ('ci_passed','merged')
           AND NOT EXISTS(SELECT 1 FROM bot_native_grants g WHERE g.botId=i.botId AND g.provider='github'
             AND g.revision=w.revision AND g.state='connected' AND g.secret IS NOT NULL))
         OR EXISTS(SELECT 1 FROM orchestration_pr_watches w WHERE w.itemId=i.id AND json_valid(w.snapshot)
            AND json_extract(w.snapshot,'$.state')='OPEN'
            AND w.rowid=(SELECT max(x.rowid) FROM orchestration_pr_watches x WHERE x.itemId=i.id AND x.pr=w.pr))
          OR EXISTS(SELECT 1 FROM orchestration_verdicts v WHERE v.itemId=i.id AND v.blocker<>''))
    ORDER BY CASE i.status WHEN 'needs_you' THEN 0 WHEN 'done' THEN 1 WHEN 'working' THEN 2
      WHEN 'planned' THEN 4 ELSE 3 END,i.updatedAt,i.number`,
    actorId,chatId,now,ctx.itemScope ?? null,ctx.itemScope ?? null,key,projectKey(ctx,source,null),binding,key,ctx.itemScope ?? null)
  const items=[]
  let more=0
  for (const raw of rows) {
    const parsed=rowSchema.safeParse(raw)
    if (!parsed.success) continue
    const record=parsed.data
    const staleAt=itemStaleAt(record,days)
    const overdue=staleAt!==null && staleAt<=now
    const delivery=itemDelivery(db,record.id)
    if (lookup && !matchesItem(ctx,lookup,record,delivery)) continue
    const {localComplete,complete,goalComplete,reportDue}=deliveryVerdict(db,delivery)
    const openPullRequests=openPrs(ctx,record.id).slice(0,8)
    if (complete && !reportDue && !openPullRequests.length) continue
    if (items.length>=limit) { more++; continue }
    items.push({itemId:record.id,itemNumber:record.number,status:record.status,localComplete,complete,goalComplete,reportDue,openPullRequests,
      active:delivery.active,needsReview:delivery.needsReview,stale:overdue && !delivery.active,
      pullRequests:delivery.pullRequests.filter(p=>!p.passed).slice(0,8).map(p=>({pr:p.pr,event:p.event,next:p.next}))})
  }
  return {items,more}
}

// Standalone plans may still need a decision even when no Worker ran.
// Match the same chat, principal, account revision and project inode as run_use.
export function unfinishedPlans(ctx:Manager,key:string,lookup?:Lookup) {
  const {db}=ctx.ws
  const plans=db.all<{id:string;origin:unknown}>(`SELECT r.id,
      CASE WHEN json_valid(c.policy) AND json_extract(c.policy,'$.initiator')=r.actorId
        THEN coalesce(json_extract(c.policy,'$.worker.workRef'),json_extract(c.policy,'$.manager.workRef')) END AS origin
    FROM orchestration_runs r
    JOIN orchestration_run_scopes s ON s.runId=r.id AND s.rootId=r.rootId
    JOIN collaboration_roots c ON c.id=r.rootId AND c.ownerId=r.actorId AND c.stopped=0
    WHERE r.actorId=? AND r.chatId=? AND r.binding=? AND s.projectKey=? AND r.rootId<>?
      AND NOT EXISTS(SELECT 1 FROM orchestration_run_items i WHERE i.runId=r.id)
      AND NOT EXISTS(SELECT 1 FROM orchestration_tasks t JOIN orchestration_dispatches d ON d.taskId=t.id
        JOIN bot_item_links l ON l.ref=d.id AND l.kind='dispatch' WHERE t.runId=r.id)
      AND EXISTS(SELECT 1 FROM orchestration_tasks t WHERE t.runId=r.id)
    ORDER BY r.rowid DESC`,ctx.actorId,ctx.chatId,ctx.binding,key,ctx.rootId)
  const ids=[]
  for (const row of plans) {
    if (lookup && !lookup.plans.has(row.id)) {
      const origin=workReference.safeParse(row.origin)
      if (!origin.success || !sameWork(origin.data,lookup.address)) continue
    }
    const tasks=db.all<Task>('SELECT * FROM orchestration_tasks WHERE runId=?',row.id)
    if (tasks.some(t=>!['succeeded','cancelled'].includes(taskOutcome(db,t))) ||
        unlinkedPullRequests(db,row.id).length || unresolved(candidatesFor(db,null,tasks.map(t=>t.id))).length)
      ids.push(row.id)
    if (ids.length>8) break
  }
  return ids
}
