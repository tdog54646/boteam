import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { workReference } from '../collaboration.mts'
import { submitPlan } from '../workers/admission.mts'
import { workerModes } from '../workers/plan.mts'
import { jobFor, jobsFor, sessionFor, specsFor, terminalStates } from '../workers/store.mts'
import { criteria, evidenceSource, expectation, proofSource, requirements, requirementsSchema, requireReview } from './acceptance.mts'
import { createTask, findTask, latest, taskView, taskWork } from './board.mts'
import { requestedFacts, requiredFacts, requireFacts } from './facts.mts'
import { verifyConditions } from './conditions.mts'
import { authority, body, once, ref, request, tool, type Manager, type Request } from './context.mts'
import { workHistory } from './directory.mts'
import { project } from './projects.mts'
import { selectExecutor } from './executors.mts'
import { recordHint, requestHints } from './associations.mts'
import { attachWork, claimRepair } from './items.mts'
import { scopeKey } from './runs.mts'
import { verifyArtifactGrant, type Task } from './store.mts'

const start=z.strictObject({
  ...request,runId:ref.optional(),workRef:workReference.optional(),taskId:ref.optional(),itemId:ref.optional(),spec:body().optional(),
  name:z.string().regex(/^[\p{L}\p{N}_-]{1,48}$/u).optional(),title:body(160).optional(),acceptance:body(1200).optional(),
  requiredFacts:requestedFacts.optional(),evidenceSource:proofSource.optional(),requirements:requirementsSchema.optional(),mode:z.enum(workerModes).optional(),agent:ref.optional(),repo:ref.optional(),worktree:ref.optional(),
  artifactFrom:ref.optional(),allowChildren:z.boolean().optional(),for:ref.optional(),
  retryOf:ref.optional(),changed:body(1000).optional(),freshReason:body(500).optional(),
})
type Start=z.output<typeof start>

function validateTask(ctx: Manager, task: Task, args: Start) {
  const view=taskView(ctx,task)
  if (!args.retryOf) {
    if (!view.ready) throw new Error('任务尚未就绪、已有派发或已经结算。')
    return
  }
  if (view.status!=='failed' || view.dispatchId!==args.retryOf || !args.changed ||
      view.pendingGates.length || view.waitingFor.length || view.conditions.some(c=>!c.met))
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
  authority(ctx,true)
  selectExecutor(ctx,executor,true)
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
  if (policy.reuseOnly && !follow) throw new Error('本轮只允许续办原 Worker，不能创建新会话。')
  if (db.get(`SELECT 1 FROM worker_batches b JOIN orchestration_followups f ON f.batchId=b.id
      WHERE b.parentTaskId=?`,attempt.task.id)) throw new Error('本轮已登记跟进，请结束回合。')
  if (!!args.taskId===!!args.spec || !!args.changed!==!!args.retryOf || args.retryOf && !args.taskId)
    throw new Error('请提供 spec 或就绪的 taskId，二者只能选一。重试必须提供原任务和失败原因的变化。')
  const selected=args.taskId ? findTask(ctx,args.taskId,args.runId) : undefined
  if (selected) validateTask(ctx,selected,args)
  const declared=selected && taskWork(ctx,selected.id)
  if (selected && args.workRef && args.workRef!==declared) throw new Error('请沿用已登记任务的工作标识。')
  const sender=chain.policy.initiator===ctx.actorId && !ctx.job && !ctx.question
  const reference=declared ?? args.workRef ?? (sender ? policy.workRef : undefined)
  const original=selected?.id ?? (follow ? db.get<{taskId:string}>(`SELECT d.taskId FROM orchestration_dispatches d
    JOIN orchestration_tasks t ON t.id=d.taskId JOIN orchestration_runs r ON r.id=t.runId
    WHERE d.id=? AND r.actorId=? AND r.chatId=? AND r.binding=?`,follow,ctx.actorId,ctx.chatId,ctx.binding)?.taskId : undefined)
  const expected=original ? criteria(db,original) : undefined
  const storedSource=original ? evidenceSource(db,original) : undefined
  const storedItems=original ? requirements(db,original) : undefined
  if (args.evidenceSource && storedSource && args.evidenceSource!==storedSource) throw new Error('派发不能覆盖原证据来源。')
  if (args.acceptance && expected && args.acceptance!==expected ||
      args.requirements && storedItems && JSON.stringify(args.requirements)!==JSON.stringify(storedItems))
    throw new Error('派发不能覆盖原任务的验收标准。')
  const facts=args.requiredFacts ?? (original ? requiredFacts(db,original) : undefined)
  const proof=storedSource ?? args.evidenceSource ?? (facts?'report':undefined)
  const items=storedItems ?? args.requirements
  const acceptance=expectation(expected ?? args.acceptance,items,proof)
  if (acceptance && ctx.question) throw new Error('咨询助手仅回报复核证据，不绑定额外验收任务。')
  const spec=selected?.spec ?? args.spec!
  const host=await project(ctx,args.repo,follow)
  const prior=follow && workHistory(ctx,host.source,host.sourceIdentity,follow)[0]
  if (prior && prior.artifactBound) throw new Error('产物核验不能直接续办，请用 artifactFrom 指定写入者的 Dispatch，启动全新只读核验。')
  if (follow && (!prior || !prior.canContinue)) throw new Error('原执行会话不可续办，请核验来源、状态和权限。')
  if (prior) {
    // A new request ID or session alias does not turn identical instructions
    // and two unchanged results into new work. Compare exact data, not intent.
    const [last,previous]=db.all<{spec:string;result:string;artifact:string|null;state:string}>(`
      SELECT t.spec,j.result,j.artifact,j.state FROM worker_session_jobs j
      JOIN worker_jobs ordered ON ordered.id=j.id
      JOIN orchestration_dispatches d ON d.id=j.id JOIN orchestration_tasks t ON t.id=d.taskId
      WHERE j.nativeSessionId=? AND j.rootId=? ORDER BY ordered.rowid DESC LIMIT 2`,prior.sessionId,ctx.rootId)
    if (last?.state==='succeeded' && previous?.state==='succeeded' && last.spec===spec && previous.spec===spec &&
        last.result===previous.result && last.artifact===previous.artifact)
      throw new Error('同一执行会话已连续两次收到相同要求并返回相同证据。请汇总结论，或明确需要核实的新信息。')
  }
  const helper=ctx.role==='question'
  const mode=prior ? z.enum(workerModes).parse(prior.mode) : args.mode ?? (helper?'review':'investigate')
  if (helper && (!ctx.question || ctx.question.id!==args.for || args.allowChildren || follow ||
      args.taskId || args.runId || mode!=='review' || !ctx.question.dispatchId || ctx.question.type!=='question') ||
      !helper && args.for) throw new Error('咨询助手只能按本次问题编号执行只读核验。')
  const selectedAgent=selectExecutor(ctx,prior ? prior.agent : args.agent,mode==='implement')
  const executor=selectedAgent.info.agent
  // New request IDs, tasks and native sessions cannot reset the same root's
  // duplicate guard. A different mode, source or artifact is independent.
  if (!args.retryOf && !args.artifactFrom && (!args.worktree || args.worktree==='current') && !ctx.job && !helper) {
    const [last,previous]=db.all<{result:string;artifact:string|null}>(`SELECT j.result,j.artifact
      FROM worker_jobs j JOIN worker_batches b ON b.id=j.batchId
      JOIN worker_session_jobs n ON n.id=j.id JOIN worker_sessions s ON s.id=n.nativeSessionId
      JOIN accounts a ON a.id=s.accountId JOIN orchestration_dispatches d ON d.id=j.id
      JOIN orchestration_tasks t ON t.id=d.taskId
      WHERE j.rootId=? AND b.actorId=? AND b.binding=? AND j.depth=1 AND j.state='succeeded'
        AND s.source=? AND a.provider=? AND json_extract(j.spec,'$.mode')=? AND t.spec=?
        AND d.control IS NULL AND json_extract(j.spec,'$.reviewOf') IS NULL
      ORDER BY j.rowid DESC LIMIT 2`,ctx.rootId,ctx.actorId,ctx.binding,host.source,executor,mode,spec)
    if (last && previous && last.result===previous.result && last.artifact===previous.artifact)
      throw new Error('两次相同工作已返回相同证据，请汇总或明确下一项不同的核验目标。')
  }
  if (!follow && !args.retryOf && !helper && !ctx.job && reference && !policy.fresh &&
      (mode==='investigate' || mode==='implement')) {
    const previous=workHistory(ctx,host.source,host.sourceIdentity,undefined,reference).find(row=>
      row.rootId!==ctx.rootId && row.canContinue && row.agent===executor && row.mode===mode)
    if (previous && !args.freshReason)
      throw new Error('同一工作已有可续办的 Worker，请向 dispatch:'+previous.dispatchId+' 发送续办要求。独立工作请说明 freshReason。')
  }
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
  if (host.projectId && !await ctx.approve({title:'允许访问本项目的其他来源目录',
      detail:host.source+'\n'+executor+' · '+mode+'\n'+spec.slice(0,4500)}))
    throw new Error('未获该目录访问授权。')
  if (selectedAgent.info.requiresApproval && !await ctx.approve({
    title:'允许改用其他本机执行器',detail:executor+' · '+mode+'\n'+spec.slice(0,4600),
  })) throw new Error('切换执行器未获批准。')
  if (mode==='implement' && !ctx.job) await permitWrite(ctx,spec,placement,executor)
  const confirm=selected ? await verifyConditions(ctx,selected) : undefined
  const step={key:args.name || 'w-'+randomUUID().slice(0,8),task:spec,mode,allowChildren:args.allowChildren,
    acceptance,reviewOf:source,reuse:prior ? prior.sessionId : undefined}
  let assigned: Task
  return submitPlan(ws,attempt,cwd,{steps:[step]},ctx.job,{
    writeApproved:mode==='implement',executor,
    folder:host.projectId && host.sourceIdentity ? {source:host.source,sourceIdentity:host.sourceIdentity} : undefined,
    before:(live,identity,primary,primaryIdentity)=>{
      const current=authority(ctx,true).policy.worker
      if (!current || current.disabled || current.reuseOnly && !follow || current.fresh && follow)
        throw new Error('本轮 Worker 会话限制已改变，请重新核实。')
      if (selectExecutor(ctx,executor,mode==='implement').binding!==selectedAgent.binding)
        throw new Error('所选执行器的本机账号已变更。')
      if (host.projectId && (primary!==host.main.source || primaryIdentity!==host.main.sourceIdentity ||
          !db.get(`SELECT 1 FROM chat_projects c JOIN project_folders f ON f.projectId=c.projectId
            WHERE c.chatId=? AND c.cwd=? AND c.projectId=? AND f.path=?`,ctx.chatId,primary,host.projectId,live)))
        throw new Error('已批准的项目目录已变更。')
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
        confirm?.()
        requireReview(db,assigned.id,acceptance,items,proof)
        if (facts) requireFacts(db,assigned.id,facts,proof==='independent')
      } else {
        assigned=createTask(ctx,{runId:args.runId,workRef:args.workRef ?? (original && taskWork(ctx,original)),spec,
          title:args.title,acceptance,requirements:items,evidenceSource:proof,requiredFacts:facts},
          true,scopeKey(ctx,primary,primaryIdentity))
      }
      const scope=db.get<{projectKey:string}>('SELECT projectKey FROM orchestration_run_scopes WHERE runId=? AND rootId=?',
        assigned.runId,ctx.rootId)
      if (scope && scope.projectKey!==scopeKey(ctx,primary,primaryIdentity)) throw new Error('计划绑定的项目已变更。')
    },
    accepted:(dispatchId,agent)=>{
      if (agent!==executor) throw new Error('执行器与已核实的授权不匹配。')
      db.run(`INSERT INTO orchestration_dispatches(id,taskId,priorId,questionId,worktree,writeApproved,createdAt)
        VALUES(?,?,?,?,?,?,?)`,dispatchId,assigned.id,follow ?? args.retryOf ?? null,args.for ?? null,placement,Number(mode==='implement'),Date.now())
      db.run('INSERT INTO orchestration_dispatch_sources(dispatchId,sourceId) VALUES(?,?)',dispatchId,attempt.task.id)
      if (host.projectId) db.run('INSERT INTO orchestration_folders(dispatchId,projectId,primaryPath) VALUES(?,?,?)',
        dispatchId,host.projectId,host.main.source)
      for (const note of [args.changed,args.freshReason]) if (note)
        db.run('INSERT INTO orchestration_notes(taskId,sourceId,note,createdAt) VALUES(?,?,?,?)',
          assigned.id,attempt.task.id,note,Date.now())
      const itemId=attachWork(ctx,dispatchId,args.itemId)
      if (sender && policy.prHints) {
        if (itemId) requestHints(db,attempt.task.id,itemId)
        else for (const ref of policy.prHints) recordHint(db,dispatchId,'request',ref)
      }
      if (!ctx.job && !ctx.question && reference && (reference.startsWith('pr:') || reference.startsWith('github:')) &&
          (!(sender && policy.prHints?.includes(reference) && !declared && !args.workRef) ||
            reference.startsWith('pr:') && reference.includes('#')))
        recordHint(db,dispatchId,declared || args.workRef?'workRef':'request',reference)
      if (itemId && (mode==='investigate' || mode==='implement')) claimRepair(ctx,itemId,dispatchId,follow ?? args.retryOf)
      return op.save({runId:assigned.runId,taskId:assigned.id,dispatchId,agent,worktree:placement,status:'queued',itemId,
        ...(prior && {priorDispatchId:prior.dispatchId,delivery:terminalStates.has(prior.status)?'reopen':'queued'}),
        ...(args.for && {questionId:args.for}),next:'end_turn'})
    },
  })
}

export function startTool(ctx: Manager) {
  return tool(ctx,'orchestration_worker_start',
    '启动单个 Worker。新任务用 spec，已有就绪任务只传 taskId 和所需执行选项。只读定位用 investigate（默认），独立复现或测试用 verify，评审用 review，写入用 implement。单独取证可用 verify 配 report。independent 表示该交付本身另需独立复核。仅复核带版本的写入产物时传 artifactFrom。queued 后请结束回合等待唤醒。',
    start,args=>once(ctx,'worker_start',args,op=>launch(ctx,args,op)))
}
