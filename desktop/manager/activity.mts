import { z } from 'zod'
import { itemStatuses } from '../../shared/bot-item-status.mts'
import { itemStaleAt } from '../../shared/workspace-deadlines.mts'
import { botPolicy } from '../collaboration.mts'
import { hash, type Manager } from './context.mts'
import { deliveryChecks, deliveryVerdict, itemDelivery } from './delivery.mts'

const rowSchema=z.object({id:z.uuid(),number:z.number().int().positive(),status:z.enum(itemStatuses),
  updatedAt:z.number().int().nonnegative(),snoozedUntil:z.number().int().nonnegative().nullable()})

export const projectKey=(ctx:Manager,source:string,inode:string|null)=>
  hash([ctx.actorId,ctx.chatId,ctx.binding,source,inode])

export function openPrs(ctx:Manager,itemId:string) {
  return deliveryChecks(ctx.ws.db,itemId).filter(p=>p.expected?.state==='OPEN' && p.event!=='unverified' && p.pr!=='invalid')
    .map(p=>p.pr)
}

// A digest is only a hint. It contains no titles, questions, worker output,
// service payloads or cross-chat memory. It cannot focus an item or wake work.
export function activeItems(ctx:Manager,source:string,inode:string|null,limit:number) {
  const {ws:{db},actorId,chatId,binding}=ctx
  const days=botPolicy(db,actorId)?.itemsStale ?? 5
  const now=Date.now()
  const key=projectKey(ctx,source,inode)
  const rows=db.all(`SELECT i.id,i.number,i.status,i.updatedAt,i.snoozedUntil FROM bot_items i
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
    if (record.status==='planned' && !overdue || items.length>=limit) { more++; continue }
    const delivery=itemDelivery(db,record.id)
    const {goalComplete,reportDue}=deliveryVerdict(db,delivery)
    const openPullRequests=openPrs(ctx,record.id).slice(0,8)
    if (delivery.complete && !reportDue && !openPullRequests.length) continue
    items.push({itemId:record.id,itemNumber:record.number,status:record.status,goalComplete,reportDue,openPullRequests,
      active:delivery.active,needsReview:delivery.needsReview,stale:overdue && !delivery.active,
      pullRequests:delivery.pullRequests.filter(p=>!p.passed).slice(0,8).map(p=>({pr:p.pr,event:p.event,next:p.next}))})
  }
  return {items,more}
}
