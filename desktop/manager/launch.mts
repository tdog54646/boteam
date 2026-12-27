import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { isReadOnlyItemRun } from '../bot-item-tool.mts'
import { turnSettings } from '../turn-data.mts'
import { submitPlan } from '../workers/admission.mts'
import { workerModes } from '../workers/plan.mts'
import { jobFor, jobsFor, sessionFor, specsFor, terminalStates } from '../workers/store.mts'
import { createTask, findTask, latest, taskView } from './board.mts'
import { authority, body, once, ref, request, tool, type Manager, type Request } from './context.mts'
import { project, workHistory } from './directory.mts'
import { dispatchRecord, verifyArtifactGrant, type Task } from './store.mts'

const start=z.strictObject({
  ...request,runId:ref.optional(),taskId:ref.optional(),spec:body().optional(),
  name:z.string().regex(/^[\p{L}\p{N}_-]{1,48}$/u).optional(),title:body(160).optional(),acceptance:body(1200).optional(),
  mode:z.enum(workerModes).optional(),agent:ref.optional(),repo:ref.optional(),worktree:ref.optional(),
  artifactFrom:ref.optional(),allowChildren:z.boolean().optional(),for:ref.optional(),
  retryOf:ref.optional(),changed:body(1000).optional(),
})
type Start=z.output<typeof start>

function validateTask(ctx: Manager, task: Task, args: Start) {
  const view=taskView(ctx,task)
  if (!args.retryOf) {
    if (!view.ready) throw new Error('任务尚未就绪、已有派发或已经结算。')
    return
  }
  if (view.status!=='failed' || view.dispatchId!==args.retryOf || !args.changed ||
      view.pendingGates.length || view.waitingFor.length)
    throw new Error('必须确认最新派发失败、说明条件变化并满足所有依赖后才能重试。')
  const {db}=ctx.ws
  const history=db.all<{started:number;uncertain:number;reported:number;control:string|null}>(`SELECT d.control,
    EXISTS(SELECT 1 FROM worker_dispatches w JOIN tasks t ON t.id=w.taskId
      WHERE w.jobId=d.id AND t.startedAt IS NOT NULL) AS started,
    EXISTS(SELECT 1 FROM worker_dispatches w JOIN tasks t ON t.id=w.taskId
      WHERE w.jobId=d.id AND (t.status='interrupted' OR (t.startedAt IS NOT NULL AND t.status<>'done'))) AS uncertain,
    EXISTS(SELECT 1 FROM worker_dispatches w WHERE w.jobId=d.id AND w.report IS NOT NULL
      AND json_extract(w.report,'$.type') IN ('worker_done','escalation')) AS reported
    FROM orchestration_dispatches d WHERE d.taskId=? ORDER BY d.rowid DESC LIMIT 3`,task.id)
  const last=history[0]
  if (!last || last.control || last.uncertain || last.started && !last.reported)
    throw new Error('上次派发被取消或执行结果不明，禁止直接重试。')
  if (history.length===3 && history.every(row=>!row.started))
    throw new Error('已连续三次启动失败，请先核实运行条件。')
}

// Resolve test → review through the writing dispatch. A follow-up verification
// must observe the same fingerprint even if the intermediate task was read-only.
function artifact(ctx: Manager, task: Task | undefined, explicit: string | undefined) {
  const {db}=ctx.ws
  const candidates=task ? taskView(ctx,task).deps.flatMap(id=>{
    const previous=latest(ctx,id)
    return previous && jobFor(db,previous.id).artifact ? [previous.id] : []
  }) : []
  if (!explicit && candidates.length>1) throw new Error('请指定需要复核的产物派发编号。')
  const id=explicit ?? candidates[0]
  if (!id) return
  if (candidates.length && !candidates.includes(id)) throw new Error('所选产物与任务的已交付依赖不符。')
  const job=jobFor(db,id)
  const spec=specsFor(jobsFor(db,job.batchId)).get(job.key)
  const writer=spec?.reviewOf ? jobFor(db,spec.reviewOf) : job
  if (!job.artifact || job.state!=='succeeded' || writer.artifact!==job.artifact ||
      !sessionFor(db,writer.sessionId).writable) throw new Error('没有已核实的可用交付版本。')
  return writer.id
}

async function permitWrite(ctx: Manager, spec: string, placement: string, executor: string) {
  const {ws,attempt:{task}}=ctx
  const chain=authority(ctx,true)
  const origin=ws.db.get<{runSettings:string}>(`SELECT t.runSettings FROM collaboration_turns c JOIN tasks t ON t.id=c.taskId
    WHERE c.rootId=? AND c.actorId=? AND c.kind IN ('initial','handoff')`,chain.rootId,ctx.actorId)
  if (chain.policy.readOnly || ctx.question || !origin || isReadOnlyItemRun(turnSettings(origin.runSettings)) ||
      isReadOnlyItemRun(ws.composer.read(ctx.chatId,task.bot))) throw new Error('本轮只读范围不能扩展为写入。')
  // No word in the user's prompt or in a model tool call is a write grant.
  if (!await ctx.approve({title:'允许 Worker 修改项目',detail:executor+' · '+placement+'\n'+spec.slice(0,4600)}))
    throw new Error('没有获得本次写入授权，请先安排只读检查。')
}

export async function launch(ctx: Manager, args: Start, op: Request, follow?: string) {
  const {ws,attempt,cwd}=ctx
  const {db}=ws
  const chain=authority(ctx,true)
  const policy=chain.policy.worker
  if (!policy || policy.disabled) throw new Error('本轮不允许创建 Worker。')
  if (!!args.taskId===!!args.spec || !!args.changed!==!!args.retryOf || args.retryOf && !args.taskId)
    throw new Error('请提供 spec 或就绪的 taskId，二者只能选一。重试必须提供原任务和失败原因的变化。')
  const selected=args.taskId ? findTask(ctx,args.taskId,args.runId) : undefined
  if (selected) validateTask(ctx,selected,args)
  const spec=selected?.spec ?? args.spec!
  const host=await project(ctx)
  if (args.repo && args.repo!==host.repoId) throw new Error('当前项目未授权该仓库。')
  const prior=follow && workHistory(ctx,host.source,host.sourceIdentity,follow)[0]
  if (prior && prior.artifactBound) throw new Error('产物核验不能直接续办，请用 artifactFrom 指定写入者的 Dispatch，启动全新只读核验。')
  if (follow && (!prior || !prior.canContinue)) throw new Error('原执行会话不可续办，请核验来源、状态和权限。')
  const helper=ctx.role==='question'
  const mode=prior ? z.enum(workerModes).parse(prior.mode) : args.mode ?? (helper?'review':'investigate')
  if (helper && (!ctx.question || ctx.question.id!==args.for || args.allowChildren || follow ||
      args.taskId || args.runId || mode!=='review' || !ctx.question.dispatchId || ctx.question.type!=='question') ||
      !helper && args.for) throw new Error('咨询助手只能按本次问题编号执行只读核验。')
  const executor=ctx.job ? attempt.task.account.provider : policy.provider ?? attempt.task.account.provider
  if (args.agent && args.agent!==executor || prior && prior.agent!==executor || !ws.adapters[executor]?.managerTools)
    throw new Error('只能使用当前执行器或用户明确指定的本机执行器。')
  const selector=args.worktree?.startsWith('dispatch:') ? args.worktree.slice(9) : undefined
  if (selector && args.artifactFrom && selector!==args.artifactFrom || args.worktree && !selector &&
      !['current','new-child','new-top-level'].includes(args.worktree))
    throw new Error('未知的工作区，请通过 worktree_ps 查看允许的选项。')
  if (!host.repo && args.worktree?.startsWith('new-')) throw new Error('目录项目只能使用已授权的当前工作区。')
  const requested=selector ?? args.artifactFrom ?? ctx.question?.dispatchId ?? undefined
  if (helper && requested!==ctx.question?.dispatchId) throw new Error('只能核验本次咨询授权的产物。')
  if (requested && mode!=='verify' && mode!=='review') throw new Error('引用已有产物仅供只读验证或独立复核。')
  const source=mode==='verify' || mode==='review' ? artifact(ctx,selected,requested) : undefined
  if (source && (args.allowChildren || args.worktree && !selector))
    throw new Error('核验产物必须使用原工作区和全新只读会话。')
  const placement=follow ? 'dispatch:'+follow : source ? 'dispatch:'+source :
    args.worktree ?? (host.repo && mode==='implement'?'new-child':'current')
  if (mode==='implement') {
    if (ctx.job) {
      if (!sessionFor(db,ctx.job.sessionId).writable || !dispatchRecord(db,ctx.job.id)?.writeApproved)
        throw new Error('上级没有写入授权。')
    } else await permitWrite(ctx,spec,placement,executor)
  }
  const step={key:args.name || 'w-'+randomUUID().slice(0,8),task:spec,mode,allowChildren:args.allowChildren,
    acceptance:args.acceptance,reviewOf:source,reuse:prior ? prior.sessionId : undefined}
  let assigned: Task
  return submitPlan(ws,attempt,cwd,{steps:[step]},ctx.job,{
    writeApproved:mode==='implement',
    before:(live,identity)=>{
      authority(ctx,true)
      if (live!==host.source || host.sourceIdentity && identity!==host.sourceIdentity)
        throw new Error('项目在派发前已更改，请重新确认。')
      if (helper && db.get(`SELECT 1 FROM orchestration_dispatches WHERE questionId=?
          UNION ALL SELECT 1 FROM orchestration_messages WHERE replyTo=?`,args.for!,args.for!))
        throw new Error('本次咨询已启动过助手或已答复。')
      if (prior && (!workHistory(ctx,live,identity,prior.dispatchId)[0]?.canContinue ||
          db.get('SELECT 1 FROM worker_session_jobs j JOIN worker_batches b ON j.batchId=b.id WHERE b.parentTaskId=? AND j.nativeSessionId=?',
            attempt.task.id,prior.sessionId))) throw new Error('原执行会话已更新，请查看最新派发。')
      if (source && ctx.question) {
        verifyArtifactGrant(db,ctx.question.id,source,ctx.rootId,ctx.chatId,ctx.actorId)
      } else if (source) {
        const record=workHistory(ctx,live,identity,source)[0]
        if (!record?.version || !record.latest || record.status!=='succeeded' || record.control ||
            record.mode!=='implement' || record.batchState==='cancelled') throw new Error('产物无权访问或版本已更改。')
      }
      if (args.taskId) {
        assigned=findTask(ctx,args.taskId,args.runId)
        if (assigned.spec!==spec) throw new Error('任务说明已更改。')
        validateTask(ctx,assigned,args)
      } else assigned=createTask(ctx,{runId:args.runId,spec,title:args.title},true)
    },
    accepted:(dispatchId,agent)=>{
      if (agent!==executor) throw new Error('执行器与已核实的授权不匹配。')
      db.run(`INSERT INTO orchestration_dispatches(id,taskId,priorId,questionId,worktree,writeApproved,createdAt)
        VALUES(?,?,?,?,?,?,?)`,dispatchId,assigned.id,follow ?? args.retryOf ?? null,args.for ?? null,placement,Number(mode==='implement'),Date.now())
      if (args.changed) db.run('INSERT INTO orchestration_notes(taskId,sourceId,note,createdAt) VALUES(?,?,?,?)',
        assigned.id,attempt.task.id,args.changed,Date.now())
      return op.save({runId:assigned.runId,taskId:assigned.id,dispatchId,agent,worktree:placement,status:'queued',
        ...(prior && {priorDispatchId:prior.dispatchId,delivery:terminalStates.has(prior.status)?'reopen':'queued'}),
        ...(args.for && {questionId:args.for}),next:'end_turn'})
    },
  })
}

export function startTool(ctx: Manager) {
  return tool(ctx,'orchestration_worker_start',
    '启动单个 Worker。spec 或就绪 taskId 二选一。默认只读调查，写入用 implement，核验用 verify 或 review。artifactFrom 指向原交付 Dispatch。独立任务可多次调用。',
    start,args=>once(ctx,'worker_start',args,op=>launch(ctx,args,op)))
}
