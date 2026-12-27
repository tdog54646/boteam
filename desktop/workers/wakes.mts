import { randomUUID } from 'node:crypto'
import { collaboration, consultationReport } from '../collaboration.mts'
import type { Database } from '../database.mts'
import { accountBinding, workerAccount } from './access.mts'
import { reserveDispatch } from './dispatch.mts'
import { jobsFor, terminalStates, type Batch, type WorkerContext } from './store.mts'

const settled=(state:string)=>['done','failed','interrupted'].includes(state)

// Cancelling an unstarted reservation already gave its caller a receipt.
// Only a cancellation after dispatch can add news about an actual execution.
export const unseenWorkerReports=`SELECT j.batchId,j.id FROM worker_jobs j
  WHERE (j.state IN ('succeeded','failed','blocked') OR j.state='cancelled' AND EXISTS(
    SELECT 1 FROM worker_dispatches d WHERE d.jobId=j.id))
  AND NOT EXISTS(SELECT 1 FROM orchestration_wakes w WHERE w.batchId=j.batchId AND w.eventId=j.id)`

export function questionStates(db: Database, parentId: string) {
  return db.all<{id:string;status:string}>(`SELECT t.id,t.status FROM orchestration_messages m
    JOIN tasks t ON t.id=m.targetId WHERE m.sourceId=? AND m.type='question'`,parentId).map(q=>({
      id:q.id,settled:settled(q.status) && (q.status!=='done' || settled(consultationReport(db,q.id)?.status ?? '')),
    }))
}

export function handlingProgress(db: Database, batchId: string) {
  return !!db.get(`SELECT 1 FROM worker_dispatches d JOIN tasks t ON t.id=d.taskId
    WHERE d.batchId=? AND d.role='progress' AND t.status NOT IN ('done','failed','interrupted')`,batchId)
}

// Slow peer-only batches join the same scheduler as Workers. Fast peer replies
// keep the original conversation's single continuation and quote handling.
function consultationBatch(ws: WorkerContext, parentId: string) {
  const {db}=ws
  const chain=collaboration(db,parentId)
  if (!chain?.policy.manager || !chain.proactive || chain.ownerId!==chain.actorId) return
  const source=db.get<{threadId:string;cwd:string;directoryIdentity:string}>(`SELECT threadId,cwd,directoryIdentity
    FROM bot_delegations WHERE parentTaskId=? AND stopped=0 AND resumeTaskId IS NULL
    UNION ALL SELECT writerThreadId,cwd,directoryIdentity FROM group_reviews WHERE parentTaskId=?
    AND purpose='question' AND stopped=0 AND resumeTaskId IS NULL`,parentId,parentId)
  if (!source) return
  const task=db.required<{accountId:string}>("SELECT accountId FROM tasks WHERE id=? AND status='done'",parentId)
  const binding=accountBinding(workerAccount(ws,task.accountId))
  if (!db.get("SELECT 1 FROM orchestration_requests WHERE sourceId=? AND binding=? AND operation='send'",parentId,binding)) return
  const id=randomUUID()
  db.run(`INSERT INTO worker_batches(id,rootId,parentTaskId,coordinatorId,chatId,actorId,threadId,binding,
    cwd,identity,request,state,deadline) VALUES(?,?,?,?,?,?,?,?,?,?,'[]','active',?)`,
    id,chain.rootId,parentId,parentId,chain.chatId,chain.actorId,source.threadId,binding,source.cwd,
    source.directoryIdentity,chain.policy.manager.deadline)
  return db.required<Batch>('SELECT * FROM worker_batches WHERE id=?',id)
}

function wake(ws: WorkerContext, parentId: string) {
  const {db}=ws
  if (!db.get('SELECT 1 FROM collaboration_turns WHERE taskId=?',parentId)) return
  const chain=collaboration(db,parentId)
  if (!chain?.policy.manager || !chain.proactive || chain.policy.manager.deadline<=Date.now() ||
      chain.ownerId!==chain.actorId) return
  const existing=db.get<Batch>('SELECT * FROM worker_batches WHERE parentTaskId=?',parentId)
  if (existing && (existing.state!=='active' || existing.parentJobId || handlingProgress(db,existing.id))) return
  const jobs=existing ? jobsFor(db,existing.id) : []
  const questions=questionStates(db,parentId)
  if (jobs.every(j=>terminalStates.has(j.state)) && questions.every(q=>q.settled)) return
  const delivered=new Set(db.all<{eventId:string}>('SELECT eventId FROM orchestration_wakes WHERE batchId=?',existing?.id ?? null)
    .map(r=>r.eventId))
  const reports=existing ? db.all<{id:string}>(`SELECT id FROM (${unseenWorkerReports}) WHERE batchId=?`,existing.id) : []
  const events=[...reports,...questions.filter(q=>q.settled && !delivered.has(q.id))].map(row=>row.id)
  if (!events.length) return
  const batch=existing ?? consultationBatch(ws,parentId)
  if (batch) reserveDispatch(ws,batch,'progress',undefined,events)
}

// Coalesce bursts, including a last result that arrives during the same
// scheduling turn. Only terminal events can create a wake, never status mail.
export class CoordinatorWakes {
  private pending=new Map<string,ReturnType<typeof setTimeout>>()
  readonly ws: WorkerContext
  constructor(ws: WorkerContext) {
    this.ws=ws
    ws.lifetime.signal.addEventListener('abort',()=>{
      for (const timer of this.pending.values()) clearTimeout(timer)
      this.pending.clear()
    },{once:true})
  }
  consider(parentId: string) {
    const {ws}=this
    if (ws.closed || this.pending.has(parentId)) return
    this.pending.set(parentId,setTimeout(()=>{
      this.pending.delete(parentId)
      if (ws.closed) return
      try {
        ws.db.transaction(()=>wake(ws,parentId))
        ws.workers.scheduleDeadline()
      } catch {
        if (!ws.closed && ws.db.get(`SELECT 1 FROM collaboration_roots r JOIN collaboration_turns c
          ON c.rootId=r.id WHERE c.taskId=? AND r.stopped=0`,parentId))
          ws.event(parentId,'中间回报未能唤醒协调者，将在本批结算时重新核对。',{kind:'meta'})
      }
    },75).unref())
  }
}
