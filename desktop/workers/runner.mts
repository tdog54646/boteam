import { storedJson } from '../../shared/guards.mts'
import { CoordinatorWakes, handlingProgress, questionStates, unseenWorkerReports } from './wakes.mts'
import { collaboration } from '../collaboration.mts'
import { errorMessage } from '../errors.mts'
import { redact } from '../native.mts'
import { dispatchRecord } from '../manager/store.mts'
import { checkWatches, expireWatches, releaseWatches } from '../manager/pr-watches.mts'
import type { TaskRow } from '../rows.mts'
import { recoverDispatch, reserveDispatch, results } from './dispatch.mts'
import { maxParallel, maxSteps, parseAnswer, parseReport } from './plan.mts'
import { batchFor, checkedJobs, dispatchFor, jobFor, jobsFor, sessionFor, specsFor, terminalStates, workerEvent,
  type Batch, type Dispatch, type Job, type JobState, type WorkerContext } from './store.mts'

const settled = (status: string) => ['done','failed','interrupted'].includes(status)
const failure = (error: unknown) => redact(errorMessage(error)).slice(0,1200)
const outstanding = "state NOT IN ('succeeded','failed','cancelled','blocked')"

type RunnerContext = WorkerContext & {
  reviews: {advance(id: string): void}
  botDelegations: {advance(id: string): void}
}

function move(ws: WorkerContext, job: Job, state: JobState, result: string) {
  const {db} = ws
  if (state==='failed' && (job.state==='resuming' || job.state==='running') && job.result &&
      db.get("SELECT 1 FROM worker_batches WHERE parentJobId=? AND state='closed'",job.id))
    result += '\n未能由直属协调者汇总，下级结果如下。\n'+job.result.slice(0,5200)
  if (!db.run(`UPDATE worker_jobs SET state=?,result=?,activeTaskId=NULL,questions=questions+?
    WHERE id=? AND state=? AND activeTaskId IS ?`,state,result,Number(state==='asking'),job.id,job.state,job.activeTaskId).changes)
    throw new Error('Worker 执行状态已改变。')
  if (terminalStates.has(state)) {
    const parent = batchFor(db,job.batchId).parentTaskId
    const status = state==='succeeded' ? '已完成' : (state==='blocked' ? '被阻塞' : '未完成')+'，'+result.slice(0,300)
    db.afterCommit(()=>ws.event(parent,'Worker '+job.key+' '+status,{kind:'meta'}))
  }
}

function completeAttempt(ws: WorkerContext, job: Job, task: TaskRow) {
  const {db} = ws
  const dispatch = dispatchFor(db,task.id)
  if (!dispatch || dispatch.jobId!==job.id || dispatch.batchId!==job.batchId)
    throw new Error('Worker 执行记录缺失。')
  const control=dispatchRecord(db,job.id)?.control
  if (control==='stopping' || control==='abandoned') {
    if (control==='stopping') db.run("UPDATE orchestration_dispatches SET control='stopped' WHERE id=?",job.id)
    return move(ws,job,'cancelled',control==='stopping'?'已停止。':'派发已撤销，不采纳迟到的回报。')
  }
  if (task.status!=='done') {
    // A retry marker can only be produced by the native host before start.
    if (!task.startedAt && job.retries===0 && dispatch.role==='work' &&
        db.get("SELECT 1 FROM worker_events WHERE taskId=? AND kind='retryable'",task.id) &&
        db.run('UPDATE collaboration_roots SET used=used+1 WHERE id=? AND stopped=0 AND used<?',job.rootId,maxSteps).changes) {
      db.run('UPDATE worker_jobs SET retries=1 WHERE id=?',job.id)
      return move(ws,job,'pending','')
    }
    return move(ws,job,'failed',task.error || 'Worker 执行中断，请核对实际结果。')
  }
  if (!task.verifiedKey) throw new Error('无法核实 Worker 的执行身份。')
  if (dispatch.role==='answer') {
    const answer = parseAnswer(storedJson(dispatch.report))
    const question = parseReport(storedJson(job.result))
    if (question.type!=='ask' || question.dispatchId!==answer.questionId) throw new Error('答疑编号不匹配。')
    return move(ws,job,'resuming',JSON.stringify(answer))
  }
  if (db.get('SELECT 1 FROM worker_batches WHERE parentTaskId=? AND parentJobId=? AND rootId=?',task.id,job.id,job.rootId))
    return move(ws,job,'waiting','')
  const report = parseReport(storedJson(dispatch.report))
  if (report.taskId!==job.id || report.dispatchId!==task.id) throw new Error('无法核实 Worker 回报。')
  if (report.type==='ask') return move(ws,job,'asking',JSON.stringify(report))
  if (report.type==='worker_done') {
    const verification=report.verification
    const outcome=verification && verification!=='passed' ? 'failed' : report.outcome
    return move(ws,job,outcome,report.body+(verification?'\n核验 '+verification:'')+
      (report.evidence?.length ? '\n证据\n'+report.evidence.join('\n') : ''))
  }
  move(ws,job,'failed',report.type==='escalation' ? report.body : '缺少有效的 Worker 报告。')
}

function ready(ws: WorkerContext, batch: Batch) {
  const {db} = ws
  const jobs = checkedJobs(db,batch)
  const specs = jobs.length ? specsFor(jobs) : new Map<string,never>()
  const candidates: Job[] = []
  let blocked = false
  for (const job of jobs) {
    if (job.state==='asking' || job.state==='resuming') candidates.unshift(job)
    if (job.state!=='pending') continue
    // A progress turn may enqueue work on an already active batch. Hold
    // those reservations to the same commit condition as the first turn.
    if (db.get(`SELECT 1 FROM orchestration_dispatch_sources s JOIN tasks t ON t.id=s.sourceId
        WHERE s.dispatchId=? AND (t.status<>'done' OR coalesce(t.verifiedKey,'')='')`,job.id)) {
      move(ws,job,'cancelled','派发回合未能正常完成，已取消尚未启动的任务。')
      blocked=true
      continue
    }
    const spec = specs.get(job.key)
    if (!spec) throw new Error('Worker 计划已变更。')
    const deps = jobs.filter(other=>spec.dependsOn.includes(other.key))
    const failed = deps.find(d=>terminalStates.has(d.state) && d.state!=='succeeded')
    if (failed) {
      move(ws,job,'blocked','依赖步骤 '+failed.key+' 未成功。')
      blocked=true
    } else if (deps.every(d=>d.state==='succeeded')) {
      // Appended work also depends on the preceding use of this session.
      // An interrupted writer may have left an unverified partial patch.
      if (spec.reuse) {
        const prior = db.get<{state:JobState;batchState:string;batchId:string}>(`SELECT j.state,b.id AS batchId,b.state AS batchState
          FROM worker_jobs j JOIN worker_batches b ON b.id=j.batchId
          JOIN worker_session_jobs a ON a.id=j.id
          WHERE a.nativeSessionId=? AND j.rowid<(SELECT rowid FROM worker_jobs WHERE id=?)
          ORDER BY j.rowid DESC LIMIT 1`,sessionFor(db,job.sessionId).id,job.id)
        if (prior && (prior.batchId===batch.id ? !terminalStates.has(prior.state) : !['closed','cancelled'].includes(prior.batchState))) continue
        if (prior?.state!=='succeeded' || prior.batchId!==batch.id && prior.batchState!=='closed') {
          move(ws,job,'blocked','原 Worker 的交付未核实，无法继续。')
          blocked=true
          continue
        }
      }
      candidates.push(job)
    }
  }
  return {jobs,candidates,blocked}
}

function reserve(ws: WorkerContext, batch: Batch, job?: Job) {
  const {db} = ws
  db.db.exec('SAVEPOINT worker_reservation')
  try {
    const role = !job ? 'summary' : job.state==='asking' ? 'answer' : job.state==='resuming' ? 'resume' : 'work'
    reserveDispatch(ws,batch,role,job)
    db.db.exec('RELEASE worker_reservation')
    return true
  } catch (error) {
    db.db.exec('ROLLBACK TO worker_reservation; RELEASE worker_reservation')
    if (job) move(ws,job,'failed',failure(error))
    else {
      db.run("UPDATE worker_batches SET state='cancelled' WHERE id=?",batch.id)
      db.afterCommit(()=>ws.event(batch.parentTaskId,'Worker 任务已结算，无法恢复原协调者。'+failure(error)))
    }
    return false
  }
}

function transition(ws: WorkerContext, batch: Batch, checkingPrs:boolean) {
  const {db} = ws
  if (batch.state==='returning') {
    const task = db.required<TaskRow>('SELECT * FROM tasks WHERE id=?',batch.resumeTaskId)
    if (!settled(task.status)) return false
    db.run("UPDATE worker_batches SET state='closed' WHERE id=?",batch.id)
    return true
  }
  if (batch.state==='waiting') {
    const parent = db.required<TaskRow>('SELECT * FROM tasks WHERE id=?',batch.parentTaskId)
    if (!settled(parent.status)) return false
    if (parent.status!=='done') {
      db.run("UPDATE worker_batches SET state='cancelled' WHERE id=?",batch.id)
      db.run("UPDATE worker_jobs SET state='cancelled' WHERE batchId=?",batch.id)
    } else db.run("UPDATE worker_batches SET state='active' WHERE id=?",batch.id)
    return true
  }
  // Consume all completed turns first. In particular a worker waiting for
  // children must release its slot even when the configured limit is one.
  let changed = false
  for (const job of jobsFor(db,batch.id)) {
    if (!job.activeTaskId) continue
    const task = db.required<TaskRow>('SELECT * FROM tasks WHERE id=?',job.activeTaskId)
    if (!settled(task.status) || ws.running.has(task.id)) continue
    try { completeAttempt(ws,job,task) }
    catch (error) { move(ws,job,'failed',failure(error)) }
    changed=true
  }
  if (changed) return true
  if (handlingProgress(db,batch.id)) return false
  const {jobs,candidates,blocked} = ready(ws,batch)
  if (blocked) return true
  if (jobs.every(job=>terminalStates.has(job.state))) {
    if (!jobs.length && db.get("SELECT 1 FROM orchestration_followups WHERE batchId=? AND kind='pr'",batch.id)) {
      // A timer or a completed native turn may call advance between two
      // network reads. Keep the return lane active until the poll settles
      // every due receipt in its snapshot. Its finally block advances us.
      if (checkingPrs) return false
      const watch=db.get<{detail:string}>(`SELECT detail FROM orchestration_followups f WHERE batchId=?
        AND EXISTS(SELECT 1 FROM orchestration_pr_watches w WHERE w.batchId=f.batchId)`,batch.id)
      if (!watch) {
        db.run("UPDATE worker_batches SET state='cancelled' WHERE id=?",batch.id)
        return true
      }
      if (!watch.detail) return false
    }
    const questions=questionStates(db,batch.parentTaskId)
    if (questions.some(q=>!q.settled)) return false
    // If a peer-only progress turn started no Workers, finish through the
    // original consultation receipt, preserving its quoting and thread rules.
    if (!jobs.length && !batch.parentJobId && questions.length) {
      db.run("UPDATE worker_batches SET state='closed' WHERE id=?",batch.id)
    } else if (batch.parentJobId) {
      const parent = jobFor(db,batch.parentJobId)
      if (parent.state==='running') return false
      if (parent.state==='waiting') move(ws,parent,'resuming',results(ws,jobs))
      db.run("UPDATE worker_batches SET state='closed' WHERE id=?",batch.id)
    } else reserve(ws,batch)
    return true
  }
  const limit = collaboration(db,batch.parentTaskId)?.policy.worker?.concurrency ?? maxParallel
  const occupied = db.required<{n:number}>(`SELECT count(*) AS n FROM worker_jobs
    WHERE rootId=? AND state IN ('running','answering')`,batch.rootId).n
  const selected = candidates.slice(0,Math.max(0,limit-occupied))
  for (const job of selected) reserve(ws,batch,job)
  return selected.length>0
}

const openBatches = "state IN ('waiting','active','returning')"

export class ManagedWorkers {
  readonly ws: RunnerContext
  private timer?: ReturnType<typeof setTimeout>
  private readonly wakes: CoordinatorWakes
  private checking?:Promise<void>
  private sessions=new Map<string,AbortController>()

  constructor(ws: RunnerContext) {
    this.ws = ws
    this.wakes=new CoordinatorWakes(ws)
    ws.lifetime.signal.addEventListener('abort',()=>{
      clearTimeout(this.timer)
      for (const id of this.sessions.keys()) this.release(id)
    },{once:true})
  }

  sessionSignal(id: string) {
    this.ws.lifetime.signal.throwIfAborted()
    const lifetime=this.sessions.get(id) ?? new AbortController()
    this.sessions.set(id,lifetime)
    return lifetime.signal
  }

  release(id: string) {
    this.sessions.get(id)?.abort()
    this.sessions.delete(id)
  }

  recover() {
    const {ws} = this
    const {db} = ws
    db.transaction(()=>releaseWatches(ws))
    // Database startup has interrupted all queued and running turns. Only
    // restore an unstarted reservation, with the original dispatch ID.
    const rows = db.all<Dispatch>(`SELECT d.* FROM worker_dispatches d JOIN tasks t ON t.id=d.taskId
      JOIN worker_batches b ON b.id=d.batchId JOIN collaboration_roots r ON r.id=b.rootId
      WHERE b.state IN ('active','returning') AND r.stopped=0 AND t.status='interrupted'
      AND t.startedAt IS NULL AND t.completedAt IS NULL AND d.report IS NULL ORDER BY d.rowid`)
    for (const row of rows) {
      if (ws.closed) return
      try { db.transaction(()=>recoverDispatch(ws,row)) }
      catch (error) {
        db.run("UPDATE tasks SET status='failed',error=?,completedAt=? WHERE id=? AND status='interrupted'",
          failure(error),new Date().toISOString(),row.taskId)
      }
    }
    this.advance()
  }

  private expire(now: number) {
    const {ws} = this
    const {db} = ws
    const expired = db.all<{taskId:string}>(`SELECT d.taskId FROM worker_dispatches d JOIN tasks t ON t.id=d.taskId
      JOIN worker_batches b ON b.id=d.batchId WHERE b.state IN ('active','returning') AND d.deadline<=?
      AND t.status IN ('queued','running','approval')`,now)
    for (const {taskId} of expired) {
      if (ws.interruptTask(taskId)) {
        workerEvent(db,taskId,'timeout','Worker 执行超时。')
        db.run("UPDATE tasks SET error='Worker 执行超时。' WHERE id=? AND status='interrupted'",taskId)
      }
    }
    for (const batch of db.all<Batch>("SELECT * FROM worker_batches WHERE state IN ('waiting','active') AND deadline<=?",now)) {
      if (expireWatches(ws,batch.id)) continue
      if (batch.state==='waiting') ws.interruptTask(batch.parentTaskId)
      db.run("UPDATE worker_jobs SET state='failed',result='Worker 计划超时。',activeTaskId=NULL WHERE batchId=? AND "+outstanding,batch.id)
    }
  }

  checkPullRequests() {
    const {ws}=this
    if (ws.closed) return Promise.resolve()
    if (!this.checking) this.checking=ws.accountOperation(checkWatches(ws)).finally(()=>{
      this.checking=undefined
      if (!ws.closed) this.advance()
    })
    return this.checking
  }

  scheduleDeadline() {
    const {ws} = this
    clearTimeout(this.timer)
    if (ws.closed) return
    const {deadline} = ws.db.required<{deadline:number|null}>(`SELECT min(deadline) AS deadline FROM (
      SELECT deadline FROM worker_batches WHERE state IN ('waiting','active')
      UNION ALL SELECT w.nextCheck FROM orchestration_pr_watches w JOIN worker_batches b ON b.id=w.batchId
        WHERE w.event IS NULL AND b.state='active' AND ?=0
      UNION ALL SELECT d.deadline FROM worker_dispatches d JOIN tasks t ON t.id=d.taskId
      JOIN worker_batches b ON b.id=d.batchId WHERE b.state IN ('active','returning')
      AND t.status IN ('queued','running','approval'))`,Number(!!this.checking))
    if (deadline!=null) this.timer=setTimeout(()=>{
      this.advance()
      if (!ws.closed) void this.checkPullRequests().catch(()=>{if (!ws.closed) this.scheduleDeadline()})
    },Math.max(1,Math.min(2_147_483_647,deadline-Date.now()))).unref()
  }

  advance(id?: string) {
    const {ws} = this
    const {db} = ws
    if (ws.closed || id && !db.get(`SELECT 1 FROM worker_batches WHERE parentTaskId=?
        UNION ALL SELECT 1 FROM worker_dispatches WHERE taskId=?
        UNION ALL SELECT 1 FROM orchestration_messages WHERE targetId=? AND type='question'`,id,id,id)) return
    this.expire(Date.now())
    const finished = new Set<string>()
    // Re-evaluate after each set of writes so dependencies declared out of
    // order and nested completions are promoted without polling.
    let changed: boolean
    do {
      changed = false
      for (const batch of db.all<Batch>('SELECT * FROM worker_batches WHERE '+openBatches+' ORDER BY rowid')) {
        if (ws.closed) return
        try {
          const moved = db.transaction(()=>{
            const current = batchFor(db,batch.id)
            const moved=current.state===batch.state && transition(ws,current,!!this.checking)
            if (moved && db.get("SELECT 1 FROM worker_batches WHERE id=? AND state IN ('closed','cancelled')",batch.id))
              releaseWatches(ws,batch.id)
            return moved
          })
          if (!moved) continue
          changed = true
        } catch (error) {
          // Malformed legacy rows must not keep a batch spinning at startup.
          db.transaction(()=>{
            db.run("UPDATE worker_batches SET state='cancelled' WHERE id=?",batch.id)
            releaseWatches(ws,batch.id)
            db.run("UPDATE worker_jobs SET state='failed',result=?,activeTaskId=NULL WHERE batchId=? AND "+outstanding,
              failure(error),batch.id)
            if (batch.parentJobId) {
              const parent=jobFor(db,batch.parentJobId)
              if (parent.state==='waiting') move(ws,parent,'failed',failure(error))
            }
          })
          ws.event(batch.parentTaskId,'Worker 计划无法继续。'+failure(error))
          changed = true
        }
        if (!batch.parentJobId && db.get("SELECT 1 FROM worker_batches WHERE id=? AND state IN ('closed','cancelled')",batch.id))
          finished.add(batch.request==='[]' ? questionStates(db,batch.parentTaskId)[0]?.id ?? batch.parentTaskId : batch.parentTaskId)
      }
    } while (changed)
    this.scheduleDeadline()
    for (const {parent} of db.all<{parent:string}>(`SELECT parentTaskId AS parent FROM worker_batches b
      WHERE state='active' AND parentJobId IS NULL AND (EXISTS(
        SELECT 1 FROM (${unseenWorkerReports}) WHERE batchId=b.id)
        OR EXISTS(SELECT 1 FROM orchestration_messages m JOIN tasks t ON t.id=m.targetId
          WHERE m.sourceId=b.parentTaskId AND m.type='question' AND t.status IN ('done','failed','interrupted')
          AND NOT EXISTS(SELECT 1 FROM orchestration_wakes w WHERE w.batchId=b.id AND w.eventId=t.id)))
      UNION SELECT m.sourceId FROM orchestration_messages m WHERE m.targetId=? AND m.type='question'
      UNION SELECT n.sourceId FROM tasks u JOIN orchestration_messages n ON n.targetId=u.id
        WHERE ? IS NULL AND u.status IN ('queued','running','approval') AND n.type='question'`,id ?? null,id ?? null))
      this.wakes.consider(parent)
    for (const parent of finished) {
      ws.reviews.advance(parent)
      ws.botDelegations.advance(parent)
    }
    if (finished.size) ws.notify()
  }
}
