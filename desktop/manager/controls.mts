import { focus } from './scope.mts'
import { z } from 'zod'
import { storedJson } from '../../shared/guards.mts'
import { workerAccount } from '../workers/access.mts'
import { maxDepth, parseReport } from '../workers/plan.mts'
import { dispatchFor, jobFor, sessionFor, terminalStates, type Job } from '../workers/store.mts'
import { currentRun, findRun } from './runs.mts'
import { requiredFacts } from './facts.mts'
import { citationRequired, criteria, evidenceSource, noteRead, requirements } from './acceptance.mts'
import { authority, once, ref, request, tool, type Manager } from './context.mts'
import { workHistory } from './directory.mts'
import { project } from './projects.mts'
import type { OrchestrationDispatch } from './store.mts'

interface Owned extends OrchestrationDispatch {
  runId: string
  rootId: string
  title: string
}
function owned(ctx: Manager, id: string, history=false) {
  const row=ctx.ws.db.get<Owned>(`SELECT d.*,t.runId,r.rootId,t.title FROM orchestration_dispatches d
    JOIN orchestration_tasks t ON t.id=d.taskId JOIN orchestration_runs r ON r.id=t.runId
    JOIN worker_jobs j ON j.id=d.id JOIN collaboration_roots c ON c.id=j.rootId
    WHERE d.id=? AND r.chatId=? AND r.actorId=? AND r.binding=? AND c.stopped=0
      AND (j.rootId=r.rootId OR EXISTS(SELECT 1 FROM orchestration_run_scopes s
        WHERE s.runId=r.id AND s.rootId=j.rootId))`,
    id,ctx.chatId,ctx.actorId,ctx.binding)
  if (!row || !history && row.rootId!==ctx.rootId) throw new Error('无法访问该派发。')
  return row
}
async function lookup(ctx: Manager, id: string) {
  const row=owned(ctx,id,true)
  if (row.rootId===ctx.rootId) return row
  const {source,sourceIdentity}=await project(ctx,undefined,id)
  if (!workHistory(ctx,source,sourceIdentity,id).length) throw new Error('该派发不属于当前项目。')
  return owned(ctx,id,true)
}

function describe(ctx: Manager, row: Owned) {
  const {db}=ctx.ws
  const job=jobFor(db,row.id)
  const task=job.activeTaskId && db.get<{status:string}>('SELECT status FROM tasks WHERE id=?',job.activeTaskId)
  return {dispatchId:job.id,taskId:row.taskId,runId:row.runId,title:row.title,state:job.state,
    control:row.control,worktree:row.worktree,version:job.artifact,priorId:row.priorId,
    execution:task && task.status,live:!!job.activeTaskId && ctx.ws.running.has(job.activeTaskId),
    settled:terminalStates.has(job.state),attemptId:job.activeTaskId,createdAt:row.createdAt}
}
function read(ctx: Manager, row: Owned) {
  const {db}=ctx.ws
  const job=jobFor(db,row.id)
  const notes=db.all<{note:string;createdAt:number}>(`SELECT n.note,n.createdAt FROM orchestration_notes n
    WHERE n.taskId=? AND n.sourceId IN (SELECT taskId FROM worker_dispatches WHERE jobId=?) ORDER BY n.rowid DESC LIMIT 30`,
    row.taskId,row.id)
  const reports=db.all<{report:string;taskId:string}>(`SELECT d.report,d.taskId FROM worker_dispatches d JOIN tasks t ON t.id=d.taskId
    WHERE d.jobId=? AND d.role IN ('work','resume') AND t.status='done' AND t.verifiedKey<>'' AND d.report IS NOT NULL ORDER BY d.rowid`,row.id)
  const declaredPullRequests=db.all<{pr:string}>(`SELECT pr FROM orchestration_pr_hints
    WHERE dispatchId=? AND origin='declaration' ORDER BY rowid`,row.id).map(r=>r.pr)
  const view={...describe(ctx,row),notes,...(declaredPullRequests.length && {declaredPullRequests}),provenance:'worker_report',evidenceSource:evidenceSource(db,row.taskId),
    citationRequired:citationRequired(db,row.taskId,job.artifact),
    requiredFacts:requiredFacts(db,row.taskId),acceptance:criteria(db,row.taskId),requirements:requirements(db,row.taskId),reports:reports.map(r=>{
    const report=parseReport(storedJson(r.report))
    if (report.taskId!==row.id || report.dispatchId!==r.taskId) throw new Error('回报与原派发不匹配。')
    return {...report,taskId:row.taskId,dispatchId:row.id,attemptId:r.taskId}
  }),
    result:terminalStates.has(job.state)?job.result.slice(0,16000):undefined}
  const latest=reports.at(-1)
  if (latest && job.state==='succeeded') noteRead(ctx,row.id,job.artifact,latest)
  return view
}

const methods=['stop','abandon','release'] as const
const title={stop:'停止此 Worker 及其下级',abandon:'撤销此派发及其下级的回报资格，不保证进程已退出',release:'释放已结算 Worker 的本地会话资源'}
type Method=typeof methods[number]

function validate(ctx: Manager, row: Owned, method: Method) {
  const {db}=ctx.ws
  const job=jobFor(db,row.id)
  const session=sessionFor(db,job.sessionId)
  workerAccount(ctx.ws,session.accountId,session.binding)
  if (row.control && row.control!=='released' || method==='release' &&
      (!terminalStates.has(job.state) || job.activeTaskId || !['succeeded','failed'].includes(job.state)))
    throw new Error('该派发已被撤销、已停止或尚未结算，不能执行此操作。')
  if (method!=='release' && (terminalStates.has(job.state) || job.activeTaskId && dispatchFor(db,job.activeTaskId)?.report))
    throw new Error('此派发已经回报或结算。')
  if (method==='release' && db.get(`SELECT 1 FROM worker_session_jobs other
    WHERE other.nativeSessionId=? AND (SELECT rowid FROM worker_jobs WHERE id=other.id)>(SELECT rowid FROM worker_jobs WHERE id=?)`,
    session.id,job.id)) throw new Error('会话已由后续派发使用。')
  return session
}

function control(ctx: Manager, row: Owned, method: Method) {
  const {ws}=ctx
  const {db}=ws
  const session=validate(ctx,row,method)
  if (method==='release') {
    db.run("UPDATE orchestration_dispatches SET control='released' WHERE id=?",row.id)
    db.afterCommit(()=>ws.workers.release(session.id))
    return {dispatchId:row.id,status:'released',retained:['history','worktree']}
  }
  const descendants=db.all<Job>(`WITH RECURSIVE tree(id,level) AS (
    SELECT id,1 FROM worker_jobs WHERE id=? AND rootId=?
    UNION ALL SELECT j.id,p.level+1 FROM worker_batches b JOIN tree p ON p.id=b.parentJobId
      JOIN worker_jobs j ON j.batchId=b.id AND j.rootId=? WHERE p.level<?)
    SELECT j.* FROM worker_jobs j JOIN tree t ON t.id=j.id ORDER BY t.level DESC`,row.id,row.rootId,row.rootId,maxDepth)
  const interrupt:string[]=[]
  for (const job of descendants) {
    if (terminalStates.has(job.state)) continue
    const state=method==='abandon'?'abandoned':job.activeTaskId?'stopping':'stopped'
    db.run('UPDATE orchestration_dispatches SET control=? WHERE id=?',state,job.id)
    if (job.activeTaskId) {
      if (method==='stop') interrupt.push(job.activeTaskId)
    } else db.run("UPDATE worker_jobs SET state='cancelled',result=? WHERE id=?",title[method],job.id)
  }
  db.afterCommit(()=>{
    for (const id of interrupt) ws.interruptTask(id)
    ws.workers.advance()
  })
  return {dispatchId:row.id,status:method==='abandon'?'abandoned':interrupt.length?'stopping':'stopped',
    exitConfirmed:false,affected:descendants.filter(j=>!terminalStates.has(j.state)).map(j=>j.id)}
}

export function workerViews(ctx: Manager) {
  const {db}=ctx.ws
  return [
    tool(ctx,'orchestration_worker_list','查看当前或指定 Run 已派发的执行尝试。',z.strictObject({runId:ref.optional()}),args=>{
      const run=args.runId?findRun(ctx,args.runId):currentRun(ctx)
      return {runId:run?.id ?? null,workers:run ? db.all<{id:string}>(`SELECT d.id FROM orchestration_dispatches d
        JOIN orchestration_tasks t ON t.id=d.taskId WHERE t.runId=? ORDER BY d.rowid`,run.id)
        .map(d=>describe(ctx,owned(ctx,d.id))):[]}
    }),
    tool(ctx,'orchestration_worker_show','查看派发状态、当前回合及资源状态。',z.strictObject({dispatchId:ref}),
      async args=>{
        const row=await lookup(ctx,args.dispatchId)
        focus(ctx,'',row.runId)
        return describe(ctx,row)
      }),
    tool(ctx,'orchestration_worker_read','读取进度、已核实的回报和证据，不返回原生会话历史。',z.strictObject({dispatchId:ref}),
      async args=>{
        const row=await lookup(ctx,args.dispatchId)
        const result=read(ctx,row)
        focus(ctx,'',row.runId)
        return result
      }),
    ...methods.map(method=>tool(ctx,'orchestration_worker_'+method,title[method]+'，需要用户确认。',
      z.strictObject({dispatchId:ref,...request}),args=>once(ctx,'worker_'+method,args,async op=>{
        authority(ctx)
        const row=await lookup(ctx,args.dispatchId)
        validate(ctx,row,method)
        if (row.control==='released') return db.transaction(()=>op.save({dispatchId:row.id,status:'already_released'}))
        if (!await ctx.approve({title:title[method],detail:row.title+'\nDispatch '+row.id}))
          throw new Error('操作未获用户确认。')
        const live=await lookup(ctx,row.id)
        return db.transaction(()=>{
          authority(ctx)
          return op.save(control(ctx,live,method))
        })
      }))),
  ]
}
