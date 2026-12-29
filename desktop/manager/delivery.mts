import { storedJson } from '../../shared/guards.mts'
import { pullRequest } from '../../shared/pull-request-ref.mts'
import { candidatesFor, unresolved } from './associations.mts'
import { commitments, managedItem } from '../bot-item-commitments.mts'
import type { Database } from '../database.mts'
import { prSnapshot, type PullRequestState } from '../github-pr-state.mts'
import { grantRevision } from './pr-grants.mts'
import { boundTransfer, maxHandoffs, outstandingReport } from './transfer.mts'
import { hash } from './version.mts'
import type { DeliveryVerdict } from '../../shared/contracts/bot-items.mts'
import type { Task } from './store.mts'

// Board, dependencies, final replies and item closure must agree on the
// latest attempt. Keep this read independent of the requesting turn.
export function taskOutcome(db:Database,task:Task) {
  const row=db.get<{state:string|null;control:string|null;criteria:string|null;verdict:string|null;
    version:string|null;artifact:string|null}>(`SELECT j.state,d.control,c.taskId AS criteria,v.verdict,v.version,j.artifact
    FROM orchestration_dispatches d LEFT JOIN worker_jobs j ON j.id=d.id
    LEFT JOIN orchestration_criteria c ON c.taskId=d.taskId LEFT JOIN orchestration_reviews v ON v.dispatchId=d.id
    WHERE d.taskId=? ORDER BY d.rowid DESC LIMIT 1`,task.id)
  if (!row) return task.state
  if (row.control==='abandoned' || row.control==='stopped') return 'cancelled'
  if (row.control==='stopping') return 'stopping'
  if (row.state==='succeeded' && row.criteria) {
    if (!row.verdict) return 'awaiting_acceptance'
    if (row.verdict!=='accept' || row.version!==row.artifact) return 'failed'
  }
  return row.state && ['succeeded','failed','blocked','cancelled'].includes(row.state) ? row.state : 'dispatched'
}

export type PrEvent='merged'|'closed'|'conflict'|'review'|'comment'|'ci_passed'|'ci_failed'|'head_changed'|'timeout'|'unavailable'

export function eventOf(initial:PullRequestState,now:PullRequestState):PrEvent|undefined {
  // P6 snapshots pinned only the commit. Missing legacy fields are not
  // evidence of a change, nor proof that a Worker delivered this PR.
  if (now.head!==initial.head || initial.branch!==undefined && now.branch!==initial.branch ||
      initial.headRepo!==undefined && now.headRepo!==initial.headRepo) return 'head_changed'
  if (now.state==='CLOSED') return 'closed'
  // A merged PR can still have a failed check or unresolved discussion.
  // End the wait independently of whether it satisfies the delivery contract.
  if (now.state==='MERGED') return 'merged'
  if (now.draft) return
  if (now.mergeable==='CONFLICTING') return 'conflict'
  if (now.checks==='FAILURE' || now.checks==='ERROR') return 'ci_failed'
  if (now.review==='CHANGES_REQUESTED' || now.unresolved || now.truncated) return 'review'
  if (now.discussion!==initial.discussion && !(initial.review!==now.review && now.review==='APPROVED')) return 'comment'
  if (now.checks==='SUCCESS' && now.mergeable==='MERGEABLE' && now.review!=='REVIEW_REQUIRED') return 'ci_passed'
  if (now.review!==initial.review) return 'comment'
  return undefined
}

function snapshotBlocker(p:PullRequestState,merge:boolean) {
  if (p.state==='CLOSED') return 'PR 已关闭'
  if (p.draft) return 'PR 仍为草稿'
  if (p.checks!=='SUCCESS') return 'CI 未通过或未确认'
  if (p.unresolved) return '仍有 '+p.unresolved+' 条未解决的评审讨论'
  if (p.truncated) return '未能核实全部评审讨论'
  if (p.review==='CHANGES_REQUESTED' || p.review==='REVIEW_REQUIRED') return '评审尚未通过'
  if (p.mergeable==='CONFLICTING') return '存在合并冲突'
  if (p.state==='MERGED') return
  if (merge) return '尚未合并'
  if (p.state!=='OPEN' || p.mergeable!=='MERGEABLE') return '尚未确认能否合并'
  return undefined
}

export function snapshotPasses(p:PullRequestState,merge=false) {
  return !snapshotBlocker(p,merge)
}

export function deliveryTasks(db:Database,itemId:string) {
  return db.all<Task>(`SELECT t.* FROM orchestration_tasks t WHERE t.runId IN (
    SELECT runId FROM orchestration_run_items WHERE itemId=?
    UNION SELECT sibling.runId FROM orchestration_tasks sibling JOIN orchestration_dispatches d ON d.taskId=sibling.id
      JOIN bot_item_links l ON l.kind='dispatch' AND l.ref=d.id AND l.itemId=?
    ) ORDER BY t.rowid`,itemId,itemId)
}

export function runItems(db:Database,runId:string,actorId:string,chatId:string) {
  return db.all<{id:string}>(`SELECT i.id FROM bot_items i WHERE i.botId=? AND i.chatId=? AND i.id IN (
    SELECT itemId FROM orchestration_run_items WHERE runId=?
    UNION SELECT l.itemId FROM bot_item_links l JOIN orchestration_dispatches d ON l.kind='dispatch' AND l.ref=d.id
      JOIN orchestration_tasks t ON t.id=d.taskId WHERE t.runId=?)`,actorId,chatId,runId,runId).map(row=>row.id)
}

type Check={denied:string|null;observation:string|null;watchId:string|null;milestone:number|null;bound:string|null;pr:string;purpose:string;dispatchId:string|null;event:string|null;snapshot:string|null;
  batchId:string|null;batchState:string|null;revision:string|null;binding:string|null;head:string|null}

export function deliveryChecks(db:Database,itemId:string,rechecking=false) {
  // Key by the stable commitment. run_use changes the root, never the
  // identity of a PR or its latest observed state.
  const rows=db.all<Check>(`WITH worker AS (
    SELECT p.*,p.rowid AS ordinal FROM orchestration_worker_prs p JOIN bot_item_links l ON l.ref=p.dispatchId
      AND l.kind='dispatch' WHERE l.itemId=?
  ),targets(pr) AS (
    SELECT ref FROM bot_item_links WHERE kind='pr' AND itemId=?
    UNION SELECT pr FROM orchestration_pr_watches WHERE itemId=?
    UNION SELECT pr FROM worker
  ) SELECT x.pr,w.watchId,milestone.checkedAt AS milestone,CASE WHEN pending.ref IS NOT NULL THEN 'unconfirmed'
      WHEN p.dispatchId IS NOT NULL AND use.purpose='reference' THEN 'delivery'
      ELSE coalesce(use.purpose,'delivery') END AS purpose,p.dispatchId AS bound,w.dispatchId,w.event,w.snapshot,w.batchId,
    w.revision,b.state AS batchState,b.binding,p.head,failure.event AS denied,failure.observation
    FROM targets x LEFT JOIN bot_item_pr_purposes use ON use.itemId=? AND use.ref=x.pr
    LEFT JOIN bot_item_unconfirmed_prs pending ON pending.itemId=use.itemId AND pending.ref=x.pr
    LEFT JOIN orchestration_pr_watches w ON w.rowid=(SELECT max(w2.rowid) FROM orchestration_pr_watches w2
      WHERE w2.itemId=? AND w2.pr=x.pr)
    LEFT JOIN orchestration_pr_rechecks failure ON failure.watchId=w.watchId
    LEFT JOIN orchestration_pr_milestones milestone ON milestone.watchId=w.watchId
    LEFT JOIN worker_batches b ON b.id=w.batchId
    LEFT JOIN worker p ON p.ordinal=(SELECT max(ordinal) FROM worker WHERE pr=x.pr)
    WHERE use.purpose IS NOT 'reference' OR w.batchId IS NOT NULL OR p.dispatchId IS NOT NULL
    ORDER BY x.pr`,itemId,itemId,itemId,itemId,itemId)
  const verified=rows.some(row=>row.event==='ci_passed' || row.event==='merged')
  const revision=verified ? grantRevision(db,db.required<{botId:string}>('SELECT botId FROM bot_items WHERE id=?',itemId).botId) : undefined
  return rows.map(row=>{
    const parsed=prSnapshot.safeParse(storedJson(row.snapshot))
    const revoked=(row.event==='ci_passed' || row.event==='merged') && (!revision || revision!==row.revision)
    const fingerprint=hash([row.watchId,row.revision,row.pr,row.snapshot,row.head,row.bound,row.dispatchId,row.event,row.milestone,row.binding,row.purpose])
    const denied=!revoked && row.observation===fingerprint ? row.denied : null
    const original=revoked?'revoked':row.bound && row.dispatchId!==row.bound ? 'unverified' : row.event ?? (!row.batchId ? 'unverified' : row.batchState==='cancelled'?'cancelled':'waiting')
    const event=!rechecking && denied || original
    const valid=typeof row.pr==='string' && pullRequest(row.pr)?.ref===row.pr
    const observed=event==='ci_passed' || event==='merged'
    const blocker=row.purpose==='unconfirmed' ? '未核实 PR 停止点，请确认用途' : observed && parsed.success ? snapshotBlocker(parsed.data,row.purpose==='merge') : undefined
    const passed=(rechecking || !denied) && valid && parsed.success && observed && (!row.head || parsed.data.head===row.head) && !blocker
    const next=passed?'verify':row.purpose==='unconfirmed'?'confirm_purpose':event==='waiting'?
      row.milestone?'await_merge':'await_checks':['timeout','expired','revoked','unavailable'].includes(event)?
      'ask_owner':['ci_failed','conflict','review'].includes(event)?'review_repair':event==='unverified'?'watch':'inspect'
    return {...row,denied,fingerprint,watching:row.event===null && row.batchState==='active',next,dispatchId:row.bound ?? row.dispatchId,pr:valid?row.pr:'invalid',event,blocker,passed,expected:parsed.success?parsed.data:undefined}
  })
}

// Withdrawing permission to report does not stop a running process.
// Check every attempt (including superseded work) and its nested children
// independently of the verdict exposed on the task board.
function executing(db:Database,itemId:string,tasks:Task[]) {
  return !!db.get(`WITH RECURSIVE work(id) AS (
    SELECT d.id FROM orchestration_dispatches d WHERE d.taskId IN (SELECT value FROM json_each(?))
    UNION SELECT ref FROM bot_item_links WHERE itemId=? AND kind='dispatch'
    UNION SELECT j.id FROM work w JOIN worker_batches b ON b.parentJobId=w.id JOIN worker_jobs j ON j.batchId=b.id
  ) SELECT 1 FROM work w JOIN worker_jobs j ON j.id=w.id
    WHERE j.state NOT IN ('succeeded','failed','blocked','cancelled') OR j.activeTaskId IS NOT NULL OR EXISTS(
      SELECT 1 FROM worker_dispatches d JOIN tasks t ON t.id=d.taskId WHERE d.jobId=j.id
        AND t.status NOT IN ('done','failed','interrupted')) LIMIT 1`,JSON.stringify(tasks.map(t=>t.id)),itemId)
}

// Walk persisted item edges even after the original coordination window
// has expired. A cycle or missing destination can never prove completion.
type Transfer={complete:boolean;active:boolean;count:number;signature?:string}
function transferred(db:Database,itemId:string,remaining:number,refresh=false):Transfer {
  const rows=db.all<{id:string|null;messageId:string|null;version:number;requireReport:number;receipt:string|null;sourceId:string|null}>(`
    SELECT h.recipientItem AS id,h.messageId,h.requireReport,i.version,p.sourceId,
      CASE WHEN t.status='done' AND t.verifiedKey<>'' AND x.taskId IS NOT NULL THEN p.evidenceVersion END AS receipt
    FROM orchestration_handoffs h LEFT JOIN bot_items i ON i.id=h.recipientItem
    LEFT JOIN orchestration_handoff_reports p ON p.messageId=h.messageId AND p.version=i.version
    LEFT JOIN tasks t ON t.id=p.sourceId AND t.botId=i.botId AND t.chatId=i.chatId
    LEFT JOIN orchestration_handoff_results x ON x.taskId=t.id WHERE h.sourceItem=? ORDER BY h.rowid LIMIT 2`,itemId)
  if (!rows.length) return {complete:true,active:false,count:0}
  const row=rows[0]!
  // Each item may be transferred once. Treat malformed or cyclic history
  // as outstanding, without recursing past the dispatch depth limit.
  if (remaining<1 || rows.length!==1 || !row.id || row.id===itemId || !row.version)
    return {complete:false,active:false,count:rows.length}
  const child=projectDelivery(db,row.id,refresh,remaining-1)
  const complete=child.complete && boundTransfer(db,row.messageId) &&
    (!row.requireReport || row.receipt===child.evidenceVersion)
  return {complete,active:child.active,count:1+child.handoff.count,
    signature:hash([row.id,row.version,child.evidenceVersion,row.sourceId,row.receipt])}
}

export function recordSignOff(db:Database,itemId:string) {
  const handoff=transferred(db,itemId,maxHandoffs)
  if (!handoff.count) return
  db.run('DELETE FROM orchestration_handoff_signoffs WHERE sourceItem=?',itemId)
  if (handoff.complete && handoff.signature) db.run(
    'INSERT INTO orchestration_handoff_signoffs(sourceItem,evidenceVersion) VALUES(?,?)',itemId,handoff.signature)
}

function projectDelivery(db:Database,itemId:string,refresh:boolean,remaining:number) {
  const handoff=transferred(db,itemId,remaining,refresh)
  const result=localDelivery(db,itemId,refresh,handoff.signature)
  const stale=result.status==='done' && handoff.signature && !db.get(
    'SELECT 1 FROM orchestration_handoff_signoffs WHERE sourceItem=? AND evidenceVersion=?',itemId,handoff.signature)
  const accepted=handoff.complete && !stale
  const complete=result.complete && accepted
  const actor=result.status==='done' && db.get<{actor:string}>(`SELECT actor FROM bot_item_events
    WHERE itemId=? AND kind IN ('created','status') ORDER BY createdAt DESC,rowid DESC LIMIT 1`,itemId)?.actor
  const closedBy:DeliveryVerdict['closedBy']=actor==='bot'||actor==='user'?actor:undefined
  const blockers=[...result.blockers,...(accepted?[]:[stale?'handoff_changed':'handoff_pending'])]
  return {...result,handoff,active:result.active || handoff.active,workComplete:result.workComplete && accepted,
    readyToClose:result.readyToClose && accepted,complete,blockers,closedBy,needsReview:result.status==='done' && !complete}
}

export function itemDelivery(db:Database,itemId:string,refresh=false) {
  return projectDelivery(db,itemId,refresh,maxHandoffs)
}

// Every public verdict uses the same meaning for complete. The internal
// per-owner result must stay local to avoid recursion between signatories.
export function completionFields(localComplete:boolean,goals:ReturnType<typeof relatedGoals>) {
  const complete=localComplete && goals.every(g=>g.othersComplete)
  return {localComplete,complete,...(goals.length ? {goalComplete:complete} : {})}
}

export function deliveryVerdict(db:Database,record:ReturnType<typeof itemDelivery>,refresh=false):DeliveryVerdict {
  const {active,workComplete,readyToClose,complete:localComplete,blockers,closedBy,needsReview,checkedAt,evidenceVersion}=record
  const goals=relatedGoals(db,[record.itemId],refresh)
  return {scope:'item',active,workComplete,readyToClose,...completionFields(localComplete,goals),
    ...(goals.length && {reportDue:localComplete && outstandingReport(db,record.itemId)}),
    blockers,closedBy,needsReview,checkedAt,evidenceVersion}
}

function localDelivery(db:Database,itemId:string,refresh:boolean,recipient?:string) {
  const {status,version,doneMeans}=db.required<{status:string;version:number;doneMeans:string}>(
    'SELECT status,version,doneMeans FROM bot_items WHERE id=?',itemId)
  const tasks=deliveryTasks(db,itemId)
  const states=tasks.map(t=>taskOutcome(db,t))
  const candidates=candidatesFor(db,itemId,tasks.map(t=>t.id))
  const checks=deliveryChecks(db,itemId)
  const pullRequests=[...checks.map(({pr,event,passed,purpose,dispatchId,blocker,next,watchId})=>
    ({itemId,pr,event,passed,purpose,dispatchId,blocker,next,watchId})),...unresolved(candidates).filter(c=>!checks.some(p=>p.pr===c.pr))]
  const running=states.some(state=>state==='dispatched' || state==='stopping') || executing(db,itemId,tasks)
  const active=running || checks.some(p=>p.watching || p.event==='waiting')
  const workComplete=!running && states.every(state=>state==='succeeded')
  const criteria=commitments(db,itemId).map(c=>{
    const evidence=c.source==='github' ? pullRequests.some(p=>p.pr===c.pr && p.passed &&
      (p.purpose===c.stopAt || p.purpose==='merge')) : c.source==='manager' || tasks.some((task,index)=>
      states[index]==='succeeded' && db.get(`SELECT 1 FROM orchestration_criteria a
        JOIN orchestration_proof_sources s ON s.taskId=a.taskId
        LEFT JOIN orchestration_requirements r ON r.taskId=a.taskId
        WHERE a.taskId=? AND s.source=? AND (a.acceptance=? OR json_valid(r.requirements)
          AND EXISTS(SELECT 1 FROM json_each(r.requirements) WHERE value=?))`,task.id,c.source,c.criterion,c.criterion))
    const approved=c.reviewer==='manager' || status==='done' && db.get(`SELECT actor FROM bot_item_events
      WHERE itemId=? AND kind='status' ORDER BY createdAt DESC,rowid DESC LIMIT 1`,itemId)?.actor==='user'
    return {...c,evidence:!!evidence,approved,ready:!!evidence && approved}
  })
  const missingContract=!!doneMeans && !criteria.length && managedItem(db,itemId) &&
    !(status==='done' && db.get("SELECT actor FROM bot_item_events WHERE itemId=? AND kind='status' ORDER BY createdAt DESC,rowid DESC LIMIT 1",itemId)?.actor==='user')
  const dispatches=tasks.length?db.all(`SELECT d.id,d.taskId,j.artifact,v.verdict,v.version FROM orchestration_dispatches d
    LEFT JOIN worker_jobs j ON j.id=d.id LEFT JOIN orchestration_reviews v ON v.dispatchId=d.id
    WHERE d.taskId IN (SELECT value FROM json_each(?)) ORDER BY d.rowid`,JSON.stringify(tasks.map(t=>t.id))):[]
  const evidenceVersion=hash([itemId,doneMeans,criteria,tasks.map((t,i)=>[t.id,states[i],t.result]),dispatches,
    checks.map(p=>[p.pr,p.purpose,p.event,p.dispatchId,p.bound,p.snapshot,p.head,p.revision,p.binding]),candidates,...(recipient?[recipient]:[])])
  const cached=!refresh && db.get<{checkedAt:number;blocker:string}>(`SELECT checkedAt,blocker
    FROM orchestration_verdicts WHERE itemId=? AND evidenceVersion=?`,itemId,evidenceVersion)
  // Keep the original receipt immutable, but project the same live result
  // on every surface until a fresh review clears it or the inputs change.
  if (cached && cached.blocker) for (const failure of db.all<{pr:string;event:string}>(
    'SELECT pr,event FROM orchestration_pr_verdicts WHERE itemId=?',itemId)) {
    const pr=pullRequests.find(p=>p.pr===failure.pr)
    if (!pr) continue
    pr.passed=false
    pr.event=failure.event
    pr.next='inspect'
    for (const c of criteria) if (c.source==='github' && c.pr===pr.pr) c.ready=c.evidence=false
  }
  const blockers=[...new Set([
    ...states.filter(s=>s!=='succeeded'),...pullRequests.filter(p=>!p.passed).map(p=>p.pr+' '+p.event),
    ...(running?['running']:[]),...(status==='canceled'?['canceled']:[]),
    ...(missingContract?['missing_contract']:[]),
    ...(criteria.some(c=>!c.evidence)?['missing_evidence']:[]),...(criteria.some(c=>!c.approved)?['user_decision']:[]),
    ...(cached && cached.blocker?[cached.blocker]:[]),
  ])]
  const readyToClose=workComplete && !blockers.length
  return {itemId,status,version,criteria,candidates,pullRequests,active,workComplete,readyToClose,complete:readyToClose && status==='done',
    evidenceVersion,checkedAt:cached?cached.checkedAt:null,blockers}
}

// Only the opaque goal and a boolean leave this projection. Never return
// an upstream title, PR address, item id, prompt or report to a recipient.
export function relatedGoals(db:Database,itemIds:string[],refresh=false) {
  if (!itemIds.length) return []
  const edges=db.all<{goalId:string;sourceItem:string;recipientItem:string|null;accepted:number}>(`WITH visible(id) AS (
    SELECT value FROM json_each(?)
  ) SELECT goalId,sourceItem,recipientItem,accepted FROM orchestration_handoffs WHERE goalId IN (
      SELECT goalId FROM orchestration_handoffs WHERE sourceItem IN visible OR recipientItem IN visible
    ) ORDER BY rowid`,JSON.stringify(itemIds))
  return [...new Set(edges.map(e=>e.goalId))].map(goalId=>{
    const others=edges.filter(e=>e.goalId===goalId)
    const ids=new Set(others.flatMap(e=>[e.sourceItem,e.recipientItem]))
    return {goalId,othersComplete:others.every(e=>e.accepted===1) && [...ids].every(id=>
      !!id && (itemIds.includes(id) || itemDelivery(db,id,refresh).complete))}
  })
}
