import { storedJson } from '../../shared/guards.mts'
import { pullRequest } from '../../shared/pull-request-ref.mts'
import type { Database } from '../database.mts'
import { prSnapshot, type PullRequestState } from '../github-pr-state.mts'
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

type Check={bound:string|null;pr:string;purpose:string;dispatchId:string|null;event:string|null;snapshot:string|null;
  batchId:string|null;batchState:string|null;revision:string|null;binding:string|null;head:string|null}

export function deliveryChecks(db:Database,itemId:string) {
  // Key by the stable commitment. run_use changes the root, never the
  // identity of a PR or its latest observed state.
  return db.all<Check>(`WITH worker AS (
    SELECT p.*,p.rowid AS ordinal FROM orchestration_worker_prs p JOIN bot_item_links l ON l.ref=p.dispatchId
      AND l.kind='dispatch' WHERE l.itemId=?
  ),targets(pr) AS (
    SELECT ref FROM bot_item_links WHERE kind='pr' AND itemId=?
    UNION SELECT pr FROM orchestration_pr_watches WHERE itemId=?
    UNION SELECT pr FROM worker
  ) SELECT x.pr,CASE WHEN p.dispatchId IS NOT NULL AND use.purpose='reference' THEN 'delivery'
      ELSE coalesce(use.purpose,'delivery') END AS purpose,p.dispatchId AS bound,w.dispatchId,w.event,w.snapshot,w.batchId,
    w.revision,b.state AS batchState,b.binding,p.head
    FROM targets x LEFT JOIN bot_item_pr_purposes use ON use.itemId=? AND use.ref=x.pr
    LEFT JOIN orchestration_pr_watches w ON w.rowid=(SELECT max(w2.rowid) FROM orchestration_pr_watches w2
      WHERE w2.itemId=? AND w2.pr=x.pr)
    LEFT JOIN worker_batches b ON b.id=w.batchId
    LEFT JOIN worker p ON p.ordinal=(SELECT max(ordinal) FROM worker WHERE pr=x.pr)
    WHERE use.purpose IS NOT 'reference' OR w.batchId IS NOT NULL OR p.dispatchId IS NOT NULL
    ORDER BY x.pr`,itemId,itemId,itemId,itemId,itemId).map(row=>{
    const parsed=prSnapshot.safeParse(storedJson(row.snapshot))
    const event=row.bound && row.dispatchId!==row.bound ? 'unverified' : row.event ?? (!row.batchId ? 'unverified' : row.batchState==='cancelled'?'cancelled':'waiting')
    const valid=typeof row.pr==='string' && pullRequest(row.pr)?.ref===row.pr
    const observed=event==='ci_passed' || event==='merged'
    const blocker=observed && parsed.success ? snapshotBlocker(parsed.data,row.purpose==='merge') : undefined
    const passed=valid && parsed.success && observed && (!row.head || parsed.data.head===row.head) && !blocker
    return {...row,dispatchId:row.bound ?? row.dispatchId,pr:valid?row.pr:'invalid',event,blocker,passed,expected:parsed.success?parsed.data:undefined}
  })
}

export function itemDelivery(db:Database,itemId:string) {
  const {status}=db.required<{status:string}>('SELECT status FROM bot_items WHERE id=?',itemId)
  const states=deliveryTasks(db,itemId).map(t=>taskOutcome(db,t))
  const pullRequests=deliveryChecks(db,itemId).map(({pr,event,passed,purpose,dispatchId,blocker})=>({itemId,pr,event,passed,purpose,dispatchId,blocker}))
  const active=states.some(state=>state==='dispatched' || state==='stopping') || pullRequests.some(p=>p.event==='waiting')
  const workComplete=states.every(state=>state==='succeeded')
  const readyToClose=status!=='canceled' && workComplete && pullRequests.every(p=>p.passed)
  return {itemId,status,pullRequests,active,workComplete,readyToClose,complete:readyToClose && status==='done'}
}
