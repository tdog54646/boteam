import { randomUUID } from 'node:crypto'
import { isReadOnlyItemRun } from '../bot-item-tool.mts'
import { hasDispatch } from '../collaboration.mts'
import { turnSettings } from '../turn-data.mts'
import type { QueuedTurn, TurnAttempt } from '../workspace-types.mts'
import { accountBinding, assertActive, chooseExecutor, validateSupervisor, workerAccount } from './access.mts'
import { identity, sourceDirectory, verifyPath } from './directory.mts'
import { maxDepth, maxSteps, parsePlan, type WorkerStep } from './plan.mts'
import { batchFor, jobFor, jobsFor, sessionFor, specsFor, type Batch, type Job, type WorkerContext } from './store.mts'

export const batchTimeout = 2 * 60 * 60 * 1000

export function previousSessions(ws: WorkerContext, task: QueuedTurn, source: string, workRef?: string) {
  return ws.db.all<{sessionId:string;taskId:string;key:string;task:string;state:string;mode:string;version:string|null}>(`SELECT
    s.id AS sessionId,j.id AS taskId,j.artifact AS version,j.key,
    substr(json_extract(j.spec,'$.task'),1,160) AS task,j.state,json_extract(j.spec,'$.mode') AS mode
    FROM worker_sessions s JOIN worker_jobs j ON j.rowid=(SELECT max(rowid) FROM worker_jobs WHERE sessionId=s.id)
    JOIN worker_jobs first ON first.rowid=(SELECT min(rowid) FROM worker_jobs WHERE sessionId=s.id)
    JOIN collaboration_roots r ON r.id=first.rootId AND r.stopped=0
    JOIN worker_batches b ON b.id=j.batchId AND b.state<>'cancelled'
    JOIN threads th ON th.chatId=s.chatId AND th.botId='worker:'||s.id AND th.accountId=s.accountId AND th.threadId=s.threadId
    WHERE s.ownerId=? AND s.chatId=? AND s.source=? AND s.directory IS NOT NULL AND j.depth=1
    AND j.reviewerId IS NULL AND json_valid(j.spec) AND json_extract(j.spec,'$.mode')<>'review'
    AND b.binding=? AND CASE WHEN json_valid(r.policy) THEN json_type(r.policy,'$.worker')='object'
      AND (? IS NULL OR json_extract(r.policy,'$.worker.workRef')=?) END
    AND j.state NOT IN ('failed','blocked','cancelled') ORDER BY j.rowid DESC LIMIT 12`,
    task.bot.id,task.chatId,source,accountBinding(task.account),workRef ?? null,workRef ?? null)
}

function receipt(ws: WorkerContext, batch: Batch) {
  return {runId:batch.rootId,batchId:batch.id,status:'queued',steps:jobsFor(ws.db,batch.id).map(j=>({
    key:j.key,taskId:j.id,sessionId:j.sessionId,
  }))}
}

function checkAncestry(ws: WorkerContext, steps: WorkerStep[], parent: Job) {
  const {db} = ws
  const normalize = (s: string) => s.normalize('NFKC').replace(/[\s\p{P}]/gu,'').toLowerCase()
  const ancestors = new Set<string>()
  let cursor: Job | undefined = parent
  while (cursor) {
    if (ancestors.has(cursor.id) || ancestors.size>=maxDepth) throw new Error('Worker 祖先链无效。')
    ancestors.add(cursor.id)
    const spec = specsFor(jobsFor(db,cursor.batchId)).get(cursor.key)
    if (!spec || !spec.allowChildren || cursor.rootId!==parent.rootId)
      throw new Error('上级未授予继续创建 Worker 的权限。')
    if (steps.some(step=>normalize(step.task)===normalize(spec.task)))
      throw new Error('禁止把同一任务交回祖先或循环转派。')
    const next: string | null = batchFor(db,cursor.batchId).parentJobId
    cursor = next ? jobFor(db,next) : undefined
  }
  if (ancestors.size!==parent.depth || parent.depth>=maxDepth) throw new Error('已达到 Worker 嵌套深度上限。')
}

// A manager submits one already selected task per tool call. All calls in the
// same native turn append to a waiting batch. Unselected DAG nodes never enter
// the legacy scheduler, even when a prerequisite has finished.
export interface ManagerStart {
  writeApproved: boolean
  executor: string
  folder?: {source:string;sourceIdentity:string}
  before(source: string, identity: string, primary:string, primaryIdentity:string): void
  accepted(dispatchId: string, agent: string): object
}
export async function submitPlan(ws: WorkerContext, attempt: TurnAttempt, cwd: string, raw: unknown, parent?: Job,
    manager?: ManagerStart) {
  const {db} = ws
  const {task} = attempt
  const steps = parsePlan(raw)
  assertActive(ws,attempt,cwd)
  const primary = await sourceDirectory(db,ws.root,task,cwd)
  const [primaryIdentity,originIdentity] = await Promise.all([identity(primary),identity(cwd)])
  const source=manager?.folder?.source ?? primary
  const sourceIdentity=manager?.folder?.sourceIdentity ?? primaryIdentity
  if (manager?.folder) await verifyPath(source,sourceIdentity)
  attempt.state.controller.signal.throwIfAborted()
  if (ws.closed) throw new Error('Worker 会话已关闭。')
  return db.transaction(()=>{
    const threadId = assertActive(ws,attempt,cwd)
    const {chain,policy} = validateSupervisor(ws,task,parent)
    if (Boolean(chain.policy.manager)!==Boolean(manager) || manager && steps.length!==1)
      throw new Error('本轮 Worker 协议不匹配。')
    manager?.before(source,sourceIdentity,primary,primaryIdentity)
    const depth = parent ? parent.depth+1 : 1
    if (parent) checkAncestry(ws,steps,parent)
    if (!parent && policy.reviewerId) {
      const reviews = steps.filter(s=>s.mode==='review')
      const review = reviews[0]
      if (!review || reviews.length!==1 || !review.dependsOn.length || review.reviewerId && review.reviewerId!==policy.reviewerId)
        throw new Error('请将指定评审人绑定到依赖前序产物的独立评审步骤。')
      if (policy.write) {
        // parsePlan has already proven the graph acyclic.
        let source = review
        while (source.artifactFrom) source=steps.find(s=>s.key===source.artifactFrom)!
        if (source.mode!=='implement') throw new Error('指定独立评审必须依赖实际写入的产物。')
      }
      review.reviewerId=policy.reviewerId
    }
    let request = JSON.stringify(steps)
    const progress=task.managed==='progress'
    const previous = progress ? db.required<Batch>(`SELECT b.* FROM worker_batches b JOIN worker_dispatches d ON d.batchId=b.id
      WHERE d.taskId=? AND d.role='progress' AND b.actorId=?`,task.id,task.bot.id) :
      db.get<Batch>('SELECT * FROM worker_batches WHERE parentTaskId=?',task.id)
    if (previous && manager) {
      if (previous.state!==(progress?'active':'waiting') || previous.rootId!==chain.rootId || previous.threadId!==threadId ||
          previous.binding!==accountBinding(task.account) || previous.identity!==originIdentity ||
          previous.parentJobId!==(parent?.id ?? null)) throw new Error('Worker 批次已启动或原会话已变更。')
      const saved=jobsFor(db,previous.id)
      if ('['+saved.map(j=>j.spec).join(',')+']'!==previous.request) throw new Error('Worker 计划已变更。')
      request='['+[...saved.map(j=>j.spec),...steps.map(step=>JSON.stringify(step))].join(',')+']'
      if (saved.some(j=>j.key===steps[0]?.key)) throw new Error('本轮已有同名 Worker。')
    } else if (previous) {
      if (previous.request!==request || previous.state!=='waiting') throw new Error('本轮已经提交 Worker 计划。')
      return receipt(ws,previous)
    }
    if (!manager && hasDispatch(db,task.id,task.groupCutoff!=null)) throw new Error('本轮已派工，请等待结果。')
    if (steps.length>chain.remaining) throw new Error('超出本轮自动协作预算，整个 Worker 计划未启动。')
    const parentBatch = parent && batchFor(db,parent.batchId)
    const origin = parentBatch ? batchFor(db,db.required<{id:string}>('SELECT id FROM worker_batches WHERE parentTaskId=?',
      parentBatch.coordinatorId).id) : undefined
    const ownerId = origin?.actorId ?? task.bot.id
    const reusable = (policy.followUp || policy.reviewLast) && !parent ? previousSessions(ws,task,source,policy.workRef) : []
    if (policy.reviewLast && (steps.length!==1 || !steps[0]?.reviewOf))
      throw new Error('请按历史任务编号复核上一轮产物。')
    const seen = new Set<string>()
    const entries = steps.map(step=>{
      const writable = step.mode==='implement'
      if (writable && (!(manager ? manager.writeApproved : policy.write) || chain.policy.readOnly || policy.readOnly ||
          isReadOnlyItemRun(task) && !(manager && (task.managed==='summary' || progress)) ||
          parent && !sessionFor(db,parent.sessionId).writable))
        throw new Error('写入步骤需要用户授权，不能扩大上级的只读权限。')
      if (step.reviewerId && (parent || step.reviewerId!==policy.reviewerId || chain.visited.has(step.reviewerId)))
        throw new Error('不能更换指定的评审人或再次联系已参与成员。')
      const {account,settings} = chooseExecutor(ws,task,step,parent ? undefined : policy.provider ?? manager?.executor)
      const binding = accountBinding(account)
      if (step.reviewOf && !manager) {
        const prior = reusable.find(row=>row.taskId===step.reviewOf)
        if (step.mode!=='review' || !policy.reviewLast || !prior?.version || prior.mode!=='implement' || prior.state!=='succeeded')
          throw new Error('该历史任务没有可核验的产物。')
        const original = sessionFor(db,prior.sessionId)
        workerAccount(ws,original.accountId,original.binding)
        if (original.sourceIdentity!==sourceIdentity) throw new Error('历史产物的原项目已变更。')
      }
      if (step.reuse) {
        const prior = reusable.find(row=>row.sessionId===step.reuse)
        if (!manager && (!prior || seen.has(prior.sessionId) || policy.fresh || prior.mode!==step.mode))
          throw new Error('请使用当前事项、项目与协调者匹配的历史 Worker 会话。')
        seen.add(step.reuse)
        const session = sessionFor(db,step.reuse)
        const saved = turnSettings(session.settings)
        if (session.binding!==binding || session.sourceIdentity!==sourceIdentity ||
            saved.permission!==settings.permission || saved.model!==settings.model || !!session.writable!==writable)
          throw new Error('Worker 账号、权限、模型或工作目录已变更。')
      }
      return {step,sessionId:step.reuse ?? randomUUID(),account,settings,binding,writable}
    })
    const id = previous?.id ?? randomUUID()
    if (!db.run('UPDATE collaboration_roots SET used=used+? WHERE id=? AND stopped=0 AND used+?<=?',
      steps.length,chain.rootId,steps.length,maxSteps).changes) throw new Error('Worker 预算不足或任务已停止。')
    if (previous) db.run('UPDATE worker_batches SET request=? WHERE id=? AND state=?',request,id,previous.state)
    else db.run(`INSERT INTO worker_batches(id,rootId,parentTaskId,coordinatorId,parentJobId,chatId,actorId,
      threadId,binding,cwd,identity,request,state,deadline) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'waiting',?)`,
      id,chain.rootId,task.id,parentBatch?.coordinatorId ?? task.id,parent?.id ?? null,task.chatId,task.bot.id,
      threadId,accountBinding(task.account),cwd,originIdentity,request,origin?.deadline ?? chain.policy.manager?.deadline ?? Date.now()+batchTimeout)
    let result: object | undefined
    for (const {step,sessionId,account,settings,binding,writable} of entries) {
      const jobId=randomUUID()
      // Keep the legacy (root,session) uniqueness constraint. Follow-ups get
      // a distinct immutable reservation, but execute on the original thread.
      let reservation=sessionId
      if (manager && step.reuse && db.get('SELECT 1 FROM worker_session_jobs WHERE rootId=? AND nativeSessionId=?',chain.rootId,sessionId)) {
        reservation=randomUUID()
        db.run(`INSERT INTO worker_sessions(id,chatId,ownerId,source,sourceIdentity,accountId,binding,settings,writable,directory,threadId)
          SELECT ?,chatId,ownerId,source,sourceIdentity,accountId,binding,settings,writable,directory,threadId
          FROM worker_sessions WHERE id=?`,reservation,sessionId)
        db.run('INSERT INTO orchestration_sessions(sessionId,originalId) VALUES(?,?)',reservation,sessionId)
      }
      if (!step.reuse) db.run(`INSERT INTO worker_sessions(id,chatId,ownerId,source,sourceIdentity,
        accountId,binding,settings,writable) VALUES(?,?,?,?,?,?,?,?,?)`,
        sessionId,task.chatId,ownerId,source,sourceIdentity,account.id,binding,JSON.stringify(settings),+writable)
      db.run(`INSERT INTO worker_jobs(id,rootId,batchId,sessionId,key,spec,reviewerId,depth,state)
        VALUES(?,?,?,?,?,?,?,?,'pending')`,jobId,chain.rootId,id,reservation,step.key,JSON.stringify(step),step.reviewerId ?? null,depth)
      if (manager) result=manager.accepted(jobId,account.provider)
    }
    db.afterCommit(()=>{
      attempt.state.skipAccountSwitch = true
      ws.workers.scheduleDeadline()
      ws.event(task.id,manager ? 'Worker '+steps[0]?.key+' 已登记。' : 'Worker 计划已登记，共 '+steps.length+' 个步骤。',{kind:'meta'})
    })
    return result ?? receipt(ws,batchFor(db,id))
  })
}
