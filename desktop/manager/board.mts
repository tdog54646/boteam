import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { storedJson } from '../../shared/guards.mts'
import { writeScope } from './executors.mts'
import { workReference } from '../collaboration.mts'
import { maxSteps } from '../workers/plan.mts'
import { jobFor } from '../workers/store.mts'
import { criteria, decision, evidenceChecks, evidenceSource, independentAttempts, proofSource, reportVerification, requirements, requirementsSchema, requireReview, verifiedDelivery, verifyDelivery } from './acceptance.mts'
import { requestedFacts, requiredFacts, requireFacts } from './facts.mts'
import { conditionView, prerequisites, registerConditions, verifyConditions } from './conditions.mts'
import { authority, body, hash, once, ref, request, tool, update, type Manager } from './context.mts'
import { candidatesFor, unassignedWork, unlinkedPullRequests, unresolved, type Candidate } from './associations.mts'
import { handoffSummaries, reportTarget } from './handoffs.mts'
import { claimKey, resolveClaim } from './pr-claims.mts'
import { deliveryScope, inspectionScope, goalFor } from './scope.mts'
import { completionFields, deliveryVerdict, itemDelivery, relatedGoals, taskOutcome } from './delivery.mts'
import { finalReview, githubProof, recheckDependencies, type Blocker } from './final-review.mts'
import { discoverPrs } from './pr-discovery.mts'
import { createRun, currentRun, findRun, runTools } from './runs.mts'
import type { Gate, OrchestrationDispatch, Task } from './store.mts'

const runArgs={runId:ref.optional()}
const taskFields={...runArgs,spec:body(),workRef:workReference.optional(),acceptance:body(1200).optional(),title:body(160).optional(),parentId:ref.optional(),
  requiredFacts:requestedFacts.optional(),evidenceSource:proofSource.optional(),requirements:requirementsSchema.optional(),waitFor:prerequisites.optional(),deps:z.array(ref).max(maxSteps-1).optional()}
const taskSchema=z.strictObject({...taskFields,...request})
type NewTask = z.output<typeof taskSchema>

export function findTask(ctx: Manager, taskId: string, runId?: string) {
  const row=ctx.ws.db.get<Task>('SELECT * FROM orchestration_tasks WHERE id=?',taskId)
  if (!row || runId && row.runId!==runId) throw new Error('任务不存在或不属于所选 Run。')
  findRun(ctx,row.runId)
  return row
}
export function taskWork(ctx:Manager,taskId:string) {
  const row=ctx.ws.db.get<{ref:string}>('SELECT ref FROM orchestration_task_work WHERE taskId=?',taskId)
  return row && workReference.parse(row.ref)
}
export function createTask(ctx: Manager, input: NewTask, quick=false, key?:string) {
  const {db}=ctx.ws
  const {remaining}=authority(ctx,true)
  const run=quick && !input.runId && !currentRun(ctx) ? createRun(ctx,input.spec.slice(0,500),key) : findRun(ctx,input.runId)
  const available=db.required<{n:number}>(`SELECT count(*) AS n FROM orchestration_tasks t
    JOIN orchestration_runs r ON r.id=t.runId WHERE r.rootId=? AND t.state IN ('pending','blocked')
    AND NOT EXISTS(SELECT 1 FROM orchestration_dispatches d WHERE d.taskId=t.id)`,ctx.rootId).n
  if (available>=remaining) throw new Error('待启动任务已达到本次协作的剩余额度。')
  const deps=new Set(input.deps)
  if (deps.size!==(input.deps?.length ?? 0)) throw new Error('不能重复登记依赖。')
  for (const c of input.waitFor ?? []) if (c.kind!=='pr') deps.add(c.taskId)
  if (deps.size>=maxSteps) throw new Error('任务依赖过多。')
  // Edges always point at a pre-existing task of this run and are immutable.
  // This gives the graph a topological order without trusting a model plan.
  for (const id of deps) findTask(ctx,id,run.id)
  if (input.parentId) findTask(ctx,input.parentId,run.id)
  const id=randomUUID()
  db.run(`INSERT INTO orchestration_tasks(id,runId,title,spec,parentId,createdAt) VALUES(?,?,?,?,?,?)`,
    id,run.id,input.title || input.spec.slice(0,80),input.spec,input.parentId ?? null,Date.now())
  if (input.workRef) db.run('INSERT INTO orchestration_task_work(taskId,ref) VALUES(?,?)',id,input.workRef)
  const source=input.evidenceSource ?? (input.requiredFacts?'report':undefined)
  requireReview(db,id,input.acceptance,input.requirements,source)
  if (input.requiredFacts) requireFacts(db,id,input.requiredFacts,source==='independent')
  for (const dep of deps) db.run('INSERT INTO orchestration_dependencies(taskId,dependencyId) VALUES(?,?)',id,dep)
  const task=findTask(ctx,id)
  if (input.waitFor) registerConditions(ctx,task,input.waitFor)
  return task
}

export function latest(ctx: Manager, taskId: string) {
  return ctx.ws.db.get<OrchestrationDispatch>(
    'SELECT * FROM orchestration_dispatches WHERE taskId=? ORDER BY rowid DESC LIMIT 1',taskId)
}

function taskState(ctx: Manager, task: Task) {
  return taskOutcome(ctx.ws.db,task)
}
export function taskView(ctx: Manager, task: Task) {
  const {db}=ctx.ws
  const deps=db.all<{dependencyId:string}>('SELECT dependencyId FROM orchestration_dependencies WHERE taskId=? ORDER BY rowid',task.id)
    .map(row=>db.required<Task>('SELECT * FROM orchestration_tasks WHERE id=? AND runId=?',row.dependencyId,task.runId))
  const gates=db.all<{id:string}>('SELECT id FROM orchestration_gates WHERE taskId=? AND decision IS NULL',task.id)
  const waiting=deps.filter(dep=>taskState(ctx,dep)!=='succeeded')
  const state=taskState(ctx,task)
  const conditions=conditionView(ctx,task)
  const ready=state==='pending' && !gates.length && !waiting.length && conditions.every(c=>c.met)
  const status=ready ? 'ready' : state==='pending' && waiting.some(dep=>['failed','blocked','cancelled'].includes(taskState(ctx,dep))) ?
    'blocked' : state==='succeeded' ? 'completed' : state
  const dispatch=latest(ctx,task.id)
  return {scope:'task' as const,evidenceVersion:hash([task.id,state,dispatch?.id,dispatch && jobFor(db,dispatch.id).artifact,conditions,gates]),
    taskId:task.id,runId:task.runId,workRef:taskWork(ctx,task.id),parentId:task.parentId,title:task.title,spec:task.spec,status,ready,
    conditions,deps:deps.map(d=>d.id),waitingFor:waiting.map(d=>d.id),pendingGates:gates.map(g=>g.id),
    requiredFacts:requiredFacts(db,task.id),acceptance:criteria(db,task.id),evidenceSource:evidenceSource(db,task.id),requirements:requirements(db,task.id),review:dispatch ? decision(db,dispatch.id) : undefined,
    version:dispatch ? jobFor(db,dispatch.id).artifact : undefined,
    dispatchId:dispatch?.id ?? null,result:(dispatch ?
      (['failed','succeeded','awaiting_acceptance'].includes(state) ? jobFor(db,dispatch.id).result : '') : task.result).slice(0,2000)}
}
function tasks(ctx: Manager, runId: string) {
  return ctx.ws.db.all<Task>('SELECT * FROM orchestration_tasks WHERE runId=? ORDER BY rowid',runId).map(task=>taskView(ctx,task))
}
function nextAction(task:ReturnType<typeof taskView>,observations:{dispatchId:string|null;event:string;passed:boolean}[],
  reviews?:ReturnType<typeof independentAttempts>) {
  switch (task.status) {
    case 'awaiting_acceptance': {
      if (reviews) {
        if (reviews.some(r=>r.state==='candidate')) return 'review'
        if (reviews.some(r=>r.state==='awaiting_acceptance')) return 'review_child'
        if (reviews.some(r=>r.state==='waiting')) return 'wait'
        return reviews.length?'inspect_review':'request_review'
      }
      if (task.evidenceSource==='github') {
        const pr=observations.find(p=>p.dispatchId===task.dispatchId)
        if (!pr?.passed) return pr?.event==='waiting'?'wait':'inspect_pr'
      }
      return 'review'
    }
    case 'ready': return 'decide'
    case 'dispatched':
    case 'stopping': return 'wait'
    case 'pending': return task.pendingGates.length ? 'resolve_gate' :
      task.conditions.some(c=>!c.met && c.kind==='pr') ? 'wait_pr' :
      task.conditions.some(c=>!c.met && c.kind==='version') ? 'verify_version' : 'wait'
    default: return 'inspect'
  }
}

// Supply identifiers and observed state, not instructions copied from earlier
// tasks. New work still needs an explicit decision and a fresh tool receipt.
export function runCheck(ctx:Manager, runId?:string,refresh=false) {
  const {db}=ctx.ws
  const {runs,itemIds,needsSelection}=inspectionScope(ctx,runId)
  const all=runs.flatMap(r=>tasks(ctx,r.id))
  const records=[...itemIds].map(id=>itemDelivery(db,id,refresh))
  const unlinked=runs.flatMap(run=>unlinkedPullRequests(db,run.id))
  const unassigned=unassignedWork(db,runs.map(r=>r.id))
  const orphanCandidates=candidatesFor(db,null,unassigned.map(u=>u.taskId))
  // Don't guess which of several commitments owns a link in the initial
  // request. Preserve every eligible address until the manager chooses.
  const candidates:(Candidate & {eligibleItemIds?:string[]})[]=[]
  const shared=new Map<string,Candidate & {eligibleItemIds?:string[]}>()
  for (const candidate of records.flatMap(record=>record.candidates)) {
    const {pr,itemId,origins}=candidate
    if (itemId && candidate.status==='unconfirmed' && !candidate.dispatchId &&
        origins.length===1 && origins[0]==='request' && db.get(
          'SELECT 1 FROM orchestration_item_pr_hints WHERE rootId=? AND itemId=? AND pr=?',ctx.rootId,itemId,pr)) {
      const previous=shared.get(pr)
      if (previous) {
        previous.eligibleItemIds ??= [previous.itemId!]
        previous.eligibleItemIds.push(itemId)
        previous.itemId=null
        continue
      }
      const entry={...candidate}
      shared.set(pr,entry)
      candidates.push(entry)
    } else candidates.push(candidate)
  }
  candidates.push(...orphanCandidates)
  const pullRequests=[...records.flatMap(record=>record.pullRequests),...unresolved(orphanCandidates),...unlinked.map(p=>({
    ...p,itemId:null,purpose:'delivery',event:'unverified',next:'link_item',passed:false,blocker:undefined,
  }))]
  const unfinished=all.filter(t=>t.status!=='completed').map(t=>{
    const independent=t.status==='awaiting_acceptance' && t.evidenceSource==='independent' && t.dispatchId ? {
      parentId:t.taskId,readyTaskIds:all.filter(a=>a.runId===t.runId && a.parentId===t.taskId && a.ready).map(a=>a.taskId),
      attempts:independentAttempts(ctx,t.dispatchId),...(t.version && {artifactFrom:t.dispatchId}),
    } : undefined
    return {
      runId:t.runId,taskId:t.taskId,status:t.status,dispatchId:t.dispatchId,
      ...(t.evidenceSource && {evidenceSource:t.evidenceSource}),...(independent && {independent}),
      ...(t.conditions.length?{conditions:t.conditions}:{}),waitingFor:t.waitingFor,pendingGates:t.pendingGates,
      next:nextAction(t,pullRequests,independent?.attempts),
      verification:t.dispatchId && (t.status==='failed' || t.status==='awaiting_acceptance') ?
        reportVerification(db,t.dispatchId) : undefined,
    }
  })
  const items=records.map(r=>({...deliveryVerdict(db,r,refresh),itemId:r.itemId,status:r.status,criteria:r.criteria,version:r.version}))
  const workComplete=(all.length>0 || items.length>0) && !unfinished.length && items.every(i=>i.workComplete)
  const readyToClose=!needsSelection && workComplete && (!items.length || !unassigned.length) && pullRequests.every(p=>p.passed) && items.every(i=>i.readyToClose)
  const localComplete=readyToClose && items.every(i=>i.localComplete)
  const goals=relatedGoals(db,[...itemIds],refresh)
  const scope=runId?'run':goals.length?'goal':ctx.itemScope?'item':'request'
  const evidenceVersion=hash([scope,runs,items.map(i=>i.evidenceVersion),all.map(t=>t.evidenceVersion),pullRequests])
  const handoffs=handoffSummaries(ctx,[...itemIds],refresh)
  return {scope,evidenceVersion,...(needsSelection && {needsSelection}),...completionFields(localComplete,goals),
    ...(handoffs.length && {handoffs}),...(goals.length && {goals,goalId:goals.length===1?goals[0]?.goalId:undefined}),
    workComplete,readyToClose,total:all.length,unfinished,items,pullRequests,candidates,unassigned,runIds:runs.map(r=>r.id)}
}

export async function checkedRun(ctx:Manager,runId?:string) {
  // Ignore an old live verdict only to decide whether a fresh inspection
  // can run. Return the same persisted projection as item details, even
  // when an unrelated pending item prevents an inspection this turn.
  const candidate=runCheck(ctx,runId,true)
  const blockers:Blocker[]=[]
  if (candidate.readyToClose) {
    const result=await finalReview(ctx,{itemIds:candidate.items.map(i=>i.itemId),runIds:candidate.runIds})
    blockers.push(...result.blockers)
    if (hash(candidate)!==hash(runCheck(ctx,runId,true)))
      blockers.push({message:'交付记录已更新，请重新核对。'})
  }
  const {runIds,...current}=candidate.items.length ? runCheck(ctx,runId) : candidate
  if (blockers.length) {
    current.localComplete=current.readyToClose=current.complete=false
    if (current.goals) current.goalComplete=false
    // Task failures were recorded on the owning item by finalReview.
    // A whole-scope failure (for example, a changed set) affects all.
    if (blockers.some(b=>!b.itemId && !b.taskId)) for (const item of current.items) {
      item.readyToClose=item.localComplete=item.complete=false
      if (item.goalComplete!==undefined) item.goalComplete=item.reportDue=false
    }
  }
  for (const pr of current.pullRequests) {
    if (pr.event==='revoked' && pr.itemId && !blockers.some(b=>b.itemId===pr.itemId && b.pr===pr.pr))
      blockers.push({itemId:pr.itemId,pr:pr.pr,event:pr.event,message:'PR '+pr.pr+' 的 GitHub 授权已变化，请核实后恢复观察。'})
  }
  // A scoped inspection describes the selected Run, but completion is a
  // claim about the whole request. Recheck any siblings before making it.
  if (runId && current.complete && !ctx.job) {
    const whole=inspectionScope(ctx)
    if (whole.needsSelection || whole.runs.some(r=>r.id!==runId) ||
        [...whole.itemIds].some(id=>!current.items.some(item=>item.itemId===id)))
      current.complete=(await checkedRun(ctx)).complete
  }
  return {...current,checkedAt:Date.now(),blockers,awaitSummary:ctx.attempt.task.managed==='progress'}
}

export async function completionNotice(ctx: Manager) {
  const {ws:{db},attempt:{task}}=ctx
  if (ctx.role!=='coordinator' && ctx.role!=='handoff' && !(ctx.role==='summary' && goalFor(ctx)) || task.managed==='progress') return
  const {unfinished,items,pullRequests,blockers,unassigned,localComplete,goalComplete,needsSelection,handoffs}=await checkedRun(ctx)
  if (needsSelection) return '仍有多份待核实的工作，请指明要继续的事项或计划。'
  const report=localComplete && reportTarget(ctx)
  if (report && report.requireReport && !report.sent) return '本环节已验收，仍需向原负责人提交交付结论。'
  // A later comment or natural follow-up has a new root. Only a fresh
  // hand-back may enter the host's receipt path. A prior receipt cannot
  // publish a draft or start another relay while the owner owes sign-off.
  if (localComplete && goalComplete===false && (!goalFor(ctx) ||
      (ctx.itemScope || ctx.selectedItem) && !db.get('SELECT 1 FROM orchestration_handoff_reports WHERE sourceId=?',task.id)))
    return '本环节已完成，整体交付仍待其他负责人核对。'
  if (blockers.length) return 'BoTeam 暂不能确认交付。'+blockers.map(b=>b.message).slice(0,5).join('')
  if (handoffs?.some(h=>h.requireReport && !h.conclusion))
    return 'BoTeam 接管方尚未确认交付，请核实接管回报中的阻塞和待办。'
  // Communicate the manager's explicit next decision. Do not replay the
  // model's draft, a worker's private report or an external comment.
  const decisions=new Set<string>()
  for (const row of unfinished) {
    const paused=db.get<{paused:string}>('SELECT paused FROM orchestration_coordination WHERE runId=? AND rootId=? AND paused IS NOT NULL',
      row.runId,ctx.rootId)
    if (paused) decisions.add('已暂停，'+paused.paused)
    for (const gateId of row.pendingGates) {
      const gate=db.get<{question:string}>('SELECT question FROM orchestration_gates WHERE id=? AND requiresUser=1 AND decision IS NULL',gateId)
      if (gate) decisions.add('等待你确认，'+gate.question)
    }
    if (row.status==='failed' && row.dispatchId) {
      const verdict=decision(db,row.dispatchId)
      if (verdict?.verdict==='rework') decisions.add('已退回，'+verdict.reason)
      else if (row.verification==='inconclusive') decisions.add('核验无法确认，需补充依据或交由你决定。')
      else if (row.verification==='failed') decisions.add('核验未通过，请核对失败记录。')
    }
  }
  const detail=decisions.size?'\n'+[...decisions].slice(0,5).map(msg=>msg.slice(0,500)).join('\n'):''
  const blocked=pullRequests.filter(p=>!p.passed)
  if (blocked.length) {
    const details=blocked.slice(0,8).map(p=>p.pr+'（'+(p.blocker ?? (p.event==='unverified'?'未核实':p.event==='waiting'?p.next==='await_merge'?'检查通过，等待合并':'等待检查':p.event))+'）')
    return 'BoTeam 交付尚未通过，待核对 PR '+details.join('、')+'。'+detail
  }
  if (items.length && unassigned.length) return 'BoTeam 还有 '+unassigned.length+' 次派发需要确认关联事项。'
  if (items.some(i=>i.blockers.includes('missing_contract')))
    return 'BoTeam 关联事项仍需核对验收条件，请先确认每项要求的证据来源与验收人。'
  const pendingCriteria=items.flatMap(i=>i.criteria).filter(c=>!c.ready)
  if (pendingCriteria.length) return 'BoTeam 仍有 '+pendingCriteria.length+' 项验收条件待确认。'+
    (pendingCriteria.some(c=>!c.approved)?'需要主人验收。':'需核对约定的证据。')+detail
  if (!unfinished.length) {
    // Answer a scoped read-only question without claiming the open item
    // was closed. Failed evidence and pending work still gate the reply.
    if (ctx.itemScope && items.length===1 && items[0]?.itemId===ctx.itemScope &&
        items[0].readyToClose && authority(ctx).policy.readOnly) return
    if (items.some(i=>!i.localComplete)) return 'BoTeam 已记录本次进展，关联事项仍需核对或结案。'
    return
  }
  const pending=unfinished.filter(t=>t.status==='awaiting_acceptance').length
  const ready=unfinished.filter(t=>t.status==='ready').length
  return 'BoTeam 任务记录中还有 '+unfinished.length+' 项未完成，其中 '+ready+' 项可启动，'+pending+' 项待验收。'+detail
}

function readGate(ctx: Manager, id: string) {
  const gate=ctx.ws.db.get<Gate>('SELECT * FROM orchestration_gates WHERE id=?',id)
  if (!gate) throw new Error('找不到决策门。')
  findTask(ctx,gate.taskId)
  return gate
}
function gateView(gate: Gate) {
  return {gateId:gate.id,taskId:gate.taskId,question:gate.question,options:storedJson(gate.options),
    requiresUser:!!gate.requiresUser,decision:gate.decision,evidence:gate.evidence,resolvedBy:gate.resolvedBy,resolvedAt:gate.resolvedAt}
}

export function boardTools(ctx: Manager) {
  const {db}=ctx.ws
  const listRunId=(id?:string)=>id ? findRun(ctx,id).id : currentRun(ctx)?.id
  return [
    ...runTools(ctx,tasks),
    tool(ctx,'orchestration_run_check','收尾前核对任务、关联事项与 PR。workComplete 仅表示工作通过，readyToClose 可进入最终验收，核对后逐项结案再查 complete。discover=true 通过授权 GitHub 重新核实受阻的 PR 依赖并按本地版本反查候选，不会自动认领。',z.strictObject({...runArgs,discover:z.boolean().optional()}),async args=>{
      if (args.runId && !deliveryScope(ctx,args.runId).runs.length) throw new Error('请指定当前会话中有权核对的 Run。')
      const discovery=args.discover ? await discoverPrs(ctx,args.runId) : undefined
      if (args.discover) await recheckDependencies(ctx,args.runId)
      return {...await checkedRun(ctx,args.runId),discovery}
    }),
    ...(!ctx.job ? [tool(ctx,'orchestration_pr_decide','用 run_check 候选原值 pr 和归属确认用途及理由。pr:? 或 pr:编号 要用 resolvedPr 补充完整仓库和编号。github:仓库#编号 可核为 issue。确认交付后仍须核实并跟踪。',
      z.strictObject({pr:ref,resolvedPr:ref.optional(),dispatchId:ref.optional(),itemId:ref.optional(),
        purpose:z.enum(['delivery','merge','reference','issue']),reason:body(800),...request}),args=>
        update(ctx,'pr_decide',args,()=>{
          const live=authority(ctx)
          if (!writeScope(ctx,live) || live.policy.reviewers?.includes(ctx.actorId)) throw new Error('只读回合不能确认交付关系。')
          const {db,botProfiles:{items}}=ctx.ws
          const claim=claimKey(args.pr)
          const candidate=runCheck(ctx).candidates.find(c=>c.pr===claim && c.status==='unconfirmed' &&
            (c.eligibleItemIds ? !!args.itemId && c.eligibleItemIds.includes(args.itemId) : c.itemId===(args.itemId ?? null)) &&
            c.dispatchId===(args.dispatchId ?? null))
          if (!candidate || !claim) throw new Error('请核实本轮尚未确认的 PR 候选及其归属。')
          const scope=deliveryScope(ctx)
          if (args.itemId ? !scope.itemIds.has(args.itemId) :
              !unassignedWork(db,scope.runs.map(r=>r.id)).some(w=>w.dispatchId===args.dispatchId))
            throw new Error('请先用 request_scope 选择要确认的原事项或计划。')
          const pr=resolveClaim(claim,args.purpose,args.resolvedPr)
          if (args.itemId && pr && args.purpose!=='issue') {
            const item=items.row(ctx.actorId,args.itemId)
            if (item.chatId!==ctx.chatId || ctx.itemScope && ctx.itemScope!==item.id) throw new Error('要核实的事项已超出授权。')
            items.link({botId:ctx.actorId,taskId:ctx.attempt.task.id,itemId:item.id,refs:[pr],purpose:args.purpose})
            db.afterCommit(()=>{items.afterWrite?.(ctx.actorId);ctx.ws.notify()})
          } else if (args.purpose==='delivery' || args.purpose==='merge') throw new Error('请先为交付派发关联事项。')
          db.run(`INSERT INTO orchestration_pr_decisions(dispatchId,itemId,pr,purpose,sourceId,reason,createdAt,resolvedPr)
            VALUES(?,?,?,?,?,?,?,?)`,candidate.dispatchId,args.itemId ?? null,claim,args.purpose,ctx.attempt.task.id,args.reason,Date.now(),
            pr && pr!==claim ? pr : null)
          return {pr:pr ?? claim,status:args.purpose,reason:args.reason}
        }))] : []),
    tool(ctx,'orchestration_task_create','同一 Run 中 deps 等前序完成。waitFor 可等前序 accepted、验收版本 version、事项 PR 的 ci_passed 或 merged。acceptance 或 requirements 须经明确验收。独立复核用 parentId 关联原任务，不将其列为 deps。',taskSchema,
      args=>update(ctx,'task_create',args,()=>taskView(ctx,createTask(ctx,args)))),
    tool(ctx,'orchestration_task_list','查看任务与阻塞原因。ready=true 仅列出可启动任务。',z.strictObject({
      ...runArgs,ready:z.boolean().optional(),status:ref.optional(),
    }),args=>{
      const runId=listRunId(args.runId)
      if (!runId) return {runId:null,tasks:[]}
      return {runId,tasks:tasks(ctx,runId).filter(t=>(!args.ready || t.ready) && (!args.status || t.status===args.status))}
    }),
    tool(ctx,'orchestration_task_update','更新尚未派出的任务。不能覆盖 Worker 回报或跳过依赖。',z.strictObject({
      taskId:ref,...runArgs,status:z.enum(['pending','blocked','ready','completed','failed','cancelled']),result:body(2000).optional(),...request,
    }),args=>once(ctx,'task_update',args,async op=>{
      authority(ctx)
      const advance=['completed','ready'].includes(args.status)
      const confirm=advance ? await verifyConditions(ctx,findTask(ctx,args.taskId,args.runId)) : undefined
      return db.transaction(()=>{
        authority(ctx)
        const task=findTask(ctx,args.taskId,args.runId)
        const view=taskView(ctx,task)
        if (view.dispatchId || ['completed','cancelled','failed'].includes(view.status))
          throw new Error('已派发或结算的任务不能直接改写。')
        if (advance && (view.waitingFor.length || view.pendingGates.length || view.conditions.some(c=>!c.met)))
          throw new Error('依赖或决策门尚未满足。')
        if (args.status==='completed' && view.acceptance) throw new Error('该任务必须取得实际交付并按标准验收。')
        if (args.status==='completed' && !args.result) throw new Error('请记录可核验的任务结果。')
        const state=args.status==='completed' ? 'succeeded' : args.status==='ready' ? 'pending' : args.status
        confirm?.()
        db.run('UPDATE orchestration_tasks SET state=?,result=? WHERE id=?',state,args.result ?? '',task.id)
        return op.save(taskView(ctx,findTask(ctx,task.id)))
      })
    })),
    tool(ctx,'orchestration_task_review','worker_read 后验收或退回。产物须传精确 version。独立复核传 reviewDispatchId。citationRequired=true 须传单条 checks，criterion=1、evidenceIndex、quote 原文摘录和 reason。验收 requirements 时 checks 每项给 criterion 和 evidenceIndex（均从 1 开始）及 reason。',z.strictObject({
      taskId:ref,dispatchId:ref,version:ref.optional(),verdict:z.enum(['accept','rework']),reason:body(2000),
      checks:evidenceChecks.optional(),reviewDispatchId:ref.optional(),...request,
    }),args=>once(ctx,'task_review',args,async op=>{
      const check=()=>{
        authority(ctx)
        const task=findTask(ctx,args.taskId)
        const view=taskView(ctx,task)
        if (view.status!=='awaiting_acceptance' || view.dispatchId!==args.dispatchId || view.pendingGates.length ||
            view.waitingFor.length) throw new Error('只能验收本任务最新的未决交付。')
        return task
      }
      const source=evidenceSource(db,check().id)
      let confirmPr:(()=>void)|undefined
      if (args.verdict==='accept') {
        await verifyDelivery(ctx,args.dispatchId,args.version,args.checks,args.reviewDispatchId)
        if (source==='github') confirmPr=await githubProof(ctx,args.dispatchId)
      } else if (args.checks || args.reviewDispatchId) throw new Error('退回时请在 reason 中明确说明缺失的条件。')
      return db.transaction(()=>{
        const task=check()
        if (source!==evidenceSource(db,task.id)) throw new Error('验收要求已变更。')
        confirmPr?.()
        const read=args.verdict==='accept' && verifiedDelivery(ctx,args.dispatchId,args.version,args.checks,args.reviewDispatchId)
        db.run(`INSERT INTO orchestration_reviews(dispatchId,sourceId,verdict,reason,version,createdAt) VALUES(?,?,?,?,?,?)`,
          args.dispatchId,ctx.attempt.task.id,args.verdict,args.reason,jobFor(db,args.dispatchId).artifact,Date.now())
        if (read) db.run('INSERT INTO orchestration_evidence(dispatchId,reader,digest,checks,standard) VALUES(?,?,?,?,2)',
          args.dispatchId,read.reader,read.digest,args.checks?JSON.stringify(args.checks):null)
        if (read && read.proof) db.run(`INSERT INTO orchestration_independent_checks(dispatchId,reviewDispatchId,reader,digest)
          VALUES(?,?,?,?)`,args.dispatchId,read.proof.reviewDispatchId,read.proof.reader,read.proof.digest)
        return op.save(taskView(ctx,task))
      })
    })),
    tool(ctx,'orchestration_gate_create','给未启动的任务增加决策门。用户专属决定需 requiresUser=true。',z.strictObject({
      taskId:ref,question:body(1000),options:z.array(body(240)).max(12).optional(),requiresUser:z.boolean().optional(),...request,
    }),args=>update(ctx,'gate_create',args,()=>{
      const task=findTask(ctx,args.taskId)
      if (task.state!=='pending' || latest(ctx,task.id)) throw new Error('只能在启动前设置决策门。')
      if (db.required<{n:number}>('SELECT count(*) AS n FROM orchestration_gates WHERE taskId=?',task.id).n>=maxSteps)
        throw new Error('任务的决策门过多。')
      const id=randomUUID()
      db.run('INSERT INTO orchestration_gates(id,taskId,question,options,requiresUser) VALUES(?,?,?,?,?)',
        id,task.id,args.question,JSON.stringify(args.options ?? []),Number(!!args.requiresUser))
      return gateView(readGate(ctx,id))
    })),
    tool(ctx,'orchestration_gate_list','查看指定 Run 或任务上的决策门。',z.strictObject({
      ...runArgs,taskId:ref.optional(),status:z.enum(['pending','resolved']).optional(),
    }),args=>{
      const runId=args.taskId ? findTask(ctx,args.taskId,args.runId).runId : listRunId(args.runId)
      if (!runId) return {runId:null,gates:[]}
      return {runId,gates:db.all<Gate>(`SELECT g.* FROM orchestration_gates g JOIN orchestration_tasks t ON t.id=g.taskId
        WHERE t.runId=? AND (? IS NULL OR t.id=?) ORDER BY g.rowid`,runId,args.taskId ?? null,args.taskId ?? null)
        .filter(g=>!args.status || (g.decision===null)===(args.status==='pending')).map(gateView)}
    }),
    tool(ctx,'orchestration_gate_resolve','根据证据作决定。允许继续用 allow=true，拒绝用 allow=false 终止该任务。用户专属决定将逐次请求确认。',z.strictObject({
      gateId:ref,decision:body(1000),evidence:body(2000),allow:z.boolean(),...request,
    }),args=>once(ctx,'gate_resolve',args,async op=>{
      authority(ctx)
      const gate=readGate(ctx,args.gateId)
      const options=z.array(z.string()).parse(storedJson(gate.options))
      if (gate.decision || options.length && !options.includes(args.decision)) throw new Error('决策已生效或选项无效。')
      if (gate.requiresUser && !await ctx.approve({title:'确认任务决策',detail:gate.question+'\n'+(args.allow?'允许继续':'终止任务')+' · '+args.decision+'\n'+args.evidence}))
        throw new Error('用户未确认，决策门仍然关闭。')
      return db.transaction(()=>{
        authority(ctx)
        const live=readGate(ctx,gate.id)
        if (live.decision || live.question!==gate.question || live.options!==gate.options || live.requiresUser!==gate.requiresUser ||
            !db.run(`UPDATE orchestration_gates SET decision=?,evidence=?,resolvedBy=?,resolvedAt=? WHERE id=? AND decision IS NULL`,
              args.decision,args.evidence,gate.requiresUser?'user':ctx.actorId,Date.now(),gate.id).changes)
          throw new Error('决策门已更新，请重新查看。')
        if (!args.allow)
          db.run("UPDATE orchestration_tasks SET state='cancelled',result=? WHERE id=? AND state IN ('pending','blocked')",
            args.decision,gate.taskId)
        return op.save({...gateView(readGate(ctx,gate.id)),allow:args.allow})
      })
    })),
  ]
}
