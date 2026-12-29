import { dispatchItem } from '../bot-item-links.mts'
import type { Database } from '../database.mts'
import { workerAccount } from '../workers/access.mts'
import { artifactVersion, deliveredCheckout } from '../workers/directory.mts'
import { jobFor, sessionFor } from '../workers/store.mts'
import { confirmedReport, criteria, evidenceSource, requirements } from './acceptance.mts'
import { unassignedWork } from './associations.mts'
import { deliveryScope } from './scope.mts'
import { signOff } from './sign-off.mts'
import { downstreamOwners, proofReader, verifyDownstreamSource, type DownstreamOwner, type EvidenceReader } from './downstream.mts'
import { active, authority, hash, type Manager } from './context.mts'
import { deliveryChecks, deliveryTasks, eventOf, itemDelivery, snapshotPasses, taskOutcome } from './delivery.mts'
import { connected, matchesPr, reportedHead, workerHead } from './pr-identity.mts'
import { project } from './projects.mts'
import type { Task } from './store.mts'

export type Blocker={message:string;event?:string;itemId?:string;pr?:string;taskId?:string}
type Target={itemIds:string[];runIds:string[]}

function latest(db:Database,taskId:string) {
  return db.get<{id:string;priorId:string|null;position:number;writer:string|null}>(`SELECT d.id,d.priorId,j.rowid AS position,json_extract(j.spec,'$.reviewOf') AS writer
    FROM orchestration_dispatches d JOIN worker_jobs j ON j.id=d.id WHERE d.taskId=? ORDER BY d.rowid DESC LIMIT 1`,taskId)
}

// Resolve the entire delivery again after external reads. An extra link,
// dispatch, change of owner or new observation invalidates this decision.
function snapshot(ctx:EvidenceReader,target:Target) {
  const {db}=ctx.ws
  const tasks=new Map<string,Task>()
  for (const id of target.runIds) for (const task of db.all<Task>('SELECT * FROM orchestration_tasks WHERE runId=? ORDER BY rowid',id))
    tasks.set(task.id,task)
  const items=target.itemIds.map(itemId=>{
    const item=db.required<{version:number;status:string}>(`SELECT version,status FROM bot_items
      WHERE id=? AND chatId=? AND botId=?`,itemId,ctx.chatId,ctx.actorId)
    for (const task of deliveryTasks(db,itemId)) tasks.set(task.id,task)
    return {itemId,...item,checks:deliveryChecks(db,itemId),evidenceVersion:itemDelivery(db,itemId,true).evidenceVersion}
  })
  const blockers:Blocker[]=[]
  const invalid=(taskId:string)=>blockers.push({taskId,event:'unverified',message:'验收报告、交付证据或授权发生变更，请重新核实。'})
  const jobs=[...tasks.values()].map(task=>{
    try {
      if (!db.get('SELECT 1 FROM orchestration_runs WHERE id=? AND actorId=? AND chatId=? AND binding=?',
          task.runId,ctx.actorId,ctx.chatId,ctx.binding) || taskOutcome(db,task)!=='succeeded')
        throw new Error('原计划、账号或任务状态已变更。')
      const dispatch=latest(db,task.id)
      if (!dispatch) return {taskId:task.id}
      const job=jobFor(db,dispatch.id)
      const session=sessionFor(db,job.sessionId)
      if (session.chatId!==ctx.chatId || session.ownerId!==ctx.actorId) throw new Error('交付身份已变更。')
      workerAccount(ctx.ws,session.accountId,session.binding)
      const acceptance=criteria(db,task.id)
      const digest=acceptance ? confirmedReport(ctx,task.id,dispatch.id) : undefined
      const github=evidenceSource(db,task.id)==='github'
        ? githubRecord(db,dispatch.id,job.artifact,hash([acceptance,requirements(db,task.id)])) : undefined
      return {taskId:task.id,dispatch,session,artifact:job.artifact,digest,github}
    } catch {
      invalid(task.id)
      return {taskId:task.id}
    }
  })
  // All reports and decisions above remain mandatory. Only a successful
  // continuation of this exact delivery replaces its live PR verification.
  for (const job of jobs) {
    if (!job.github || !job.dispatch) continue
    const prior=job.dispatch
    const replaced=jobs.some(next=>next.dispatch?.priorId===prior.id && next.dispatch.position>prior.position &&
      next.session?.id===job.session?.id && next.github?.target===job.github?.target)
    if (!replaced) try { requiredPr(ctx,prior.id) } catch { invalid(job.taskId) }
  }
  return {jobs,items,blockers}
}

function githubRecord(db:Database,id:string,version:string|null,contract:string) {
  const head=reportedHead(db,id)
  const itemId=dispatchItem(db,id)
  const record=head && db.get<{pr:string}>(`SELECT pr FROM orchestration_worker_prs
    WHERE dispatchId=? AND version IS ? AND repository=? AND branch=? AND head=?`,id,version,head.repository,head.branch,head.head)
  if (!record || !itemId) throw new Error('交付提交、报告或事项已变更。')
  return {head,target:hash([itemId,record.pr,contract])}
}

type Check=ReturnType<typeof deliveryChecks>[number]

export async function inspectPr(ctx:Manager,check:Check,signal:AbortSignal,owner?:DownstreamOwner) {
  const {ws}=ctx
  const {actorId,binding}=owner ?? ctx
  const {pr,revision,expected,dispatchId}=check
  if (!expected || !revision || !check.passed || binding!==check.binding || connected(ws,actorId)!==revision)
    throw new Error('GitHub 连接或上次 PR 核对已失效。')
  if (check.head && dispatchId) {
    if (owner) await verifyDownstreamSource(ws,owner,dispatchId)
    else {
      const current=await project(ctx,undefined,dispatchId)
      const original=sessionFor(ws.db,jobFor(ws.db,dispatchId).sessionId)
      if (current.source!==original.source || current.sourceIdentity!==original.sourceIdentity)
        throw new Error('PR 关联项目已变更。')
    }
  }
  const fresh=await ws.botServices.nativeConnectors.pullRequest(actorId,revision,pr,signal)
  if (!snapshotPasses(fresh,check.purpose==='merge') || fresh.head!==expected.head ||
      fresh.headRepo!==expected.headRepo || fresh.branch!==expected.branch || fresh.discussion!==expected.discussion)
    return fresh.discussion!==expected.discussion ? 'comment' : eventOf(expected,fresh) ?? 'unverified'
  if (check.head && dispatchId) {
    const local=await workerHead(ws,dispatchId,signal)
    if (!local || !matchesPr(local,pr,fresh)) throw new Error('PR 不匹配交付版本。')
  }
  return undefined
}

// A failed admission must also be visible to the board, the item and the
// next turn. Tie it to the exact observation, not a task's mutable status.
export async function inspectDependency(ctx:Manager,check:Check,signal:AbortSignal) {
  let event:string|undefined
  try { event=await inspectPr(ctx,check,signal) }
  catch { event='unavailable' }
  const {db}=ctx.ws
  ctx.attempt.state.controller.signal.throwIfAborted()
  authority(ctx)
  if (event) db.run(`INSERT INTO orchestration_pr_rechecks(watchId,observation,event)
    SELECT watchId,?,? FROM orchestration_pr_watches WHERE watchId=? AND revision=? AND snapshot=?
    ON CONFLICT(watchId) DO UPDATE SET observation=excluded.observation,event=excluded.event`,
    check.fingerprint,event,check.watchId,check.revision,check.snapshot)
  else if (check.denied) db.run(`DELETE FROM orchestration_pr_rechecks
    WHERE watchId=? AND observation=? AND event=?`,check.watchId,check.fingerprint,check.denied)
  return event
}

// Explicit discovery can retry a rejected prerequisite. Passes are
// never cached as a substitute for the fresh admission and final checks.
export async function recheckDependencies(ctx:Manager,runId?:string) {
  const signal=AbortSignal.any([ctx.attempt.state.controller.signal,AbortSignal.timeout(30_000)])
  for (const id of deliveryScope(ctx,runId).itemIds) for (const check of deliveryChecks(ctx.ws.db,id,true)) {
    if (!check.denied || !check.expected || !check.revision) continue
    const milestone=check.event==='waiting' && !!check.milestone && snapshotPasses(check.expected)
    if (!check.passed && !milestone) continue
    authority(ctx)
    signal.throwIfAborted()
    await inspectDependency(ctx,milestone ? {...check,passed:milestone,purpose:'delivery'} : check,signal)
  }
}

function requiredPr(ctx:EvidenceReader,dispatchId:string,rechecking=false) {
  const {db}=ctx.ws
  const itemId=dispatchItem(db,dispatchId)
  const check=itemId && deliveryChecks(db,itemId,rechecking).find(p=>p.dispatchId===dispatchId && p.head && p.passed)
  if (!check) throw new Error('需要与本次 Worker 提交相符、已通过的 PR 观察记录。')
  return check
}

export async function githubProof(ctx:Manager,dispatchId:string) {
  const signal=ctx.attempt.state.controller.signal
  const check=requiredPr(ctx,dispatchId,true)
  try { if (await inspectDependency(ctx,check,signal)) throw new Error('PR 已改变。') } catch {
    signal.throwIfAborted()
    throw new Error('当前 PR 提交、检查或授权未通过复核。')
  }
  return ()=>{
    if (connected(ctx.ws,ctx.actorId)!==check.revision || requiredPr(ctx,dispatchId).fingerprint!==check.fingerprint)
      throw new Error('PR 观察记录或授权已变更。')
  }
}

export async function inspectArtifact(ctx:Manager,id:string,version:string,signal:AbortSignal,owner?:DownstreamOwner) {
  const {ws}=ctx
  const session=sessionFor(ws.db,jobFor(ws.db,id).sessionId)
  if (owner) await verifyDownstreamSource(ws,owner,id)
  else {
    const scope=await project(ctx,undefined,id)
    if (scope.source!==session.source || scope.sourceIdentity!==session.sourceIdentity ||
        session.chatId!==ctx.chatId || session.ownerId!==ctx.actorId) throw new Error('原交付目录已变更。')
  }
  const {row}=await deliveredCheckout(ws.db,ws.root,session,signal)
  if (await artifactVersion(row,signal)!==version) throw new Error('交付版本已变更。')
}

type Inspection={owner?:DownstreamOwner;data:ReturnType<typeof snapshot>}

function inspectionPlan(ctx:Manager,target:Target) {
  const root=snapshot(ctx,target)
  const plan:Inspection[]=[{data:root}]
  for (const origin of target.itemIds) {
    try {
      for (const owner of downstreamOwners(ctx,[origin])) {
        const data=snapshot(proofReader(ctx.ws,owner),{itemIds:[owner.itemId],runIds:[]})
        plan.push({owner,data})
      }
    } catch {
      // Persist a failure for this origin even if its downstream grant
      // was lost before the first read. Do not invalidate sibling items.
      root.blockers.push(downstreamFailure(origin))
    }
  }
  return plan
}

async function inspect(ctx:Manager,{owner,data:initial}:Inspection,signal:AbortSignal,guard:()=>void) {
  const turn=ctx.attempt.state.controller.signal
  const blockers:Blocker[]=[]
  for (const item of initial.items) for (const check of item.checks) {
    let event:string|undefined
    try {
      guard()
      signal.throwIfAborted()
      event=await inspectPr(ctx,check,signal,owner)
      if (!event) continue
    } catch {
      turn.throwIfAborted()
      event='unavailable'
    }
    blockers.push({itemId:item.itemId,pr:check.pr,event,
      message:'PR '+check.pr+' 的提交、检查或 GitHub 授权无法复核（'+event+'），请更新观察记录。'})
  }
  // A correction may intentionally replace the previous bytes on the same
  // session. Only a newer successful delivery in this scope can supersede it.
  const replaced=new Set(initial.jobs.flatMap(j=>j.dispatch?.priorId && j.artifact ? [j.dispatch.priorId] : []))
  const seen=new Set<string>()
  for (const job of initial.jobs) {
    if (!job.dispatch || !job.artifact || replaced.has(job.dispatch.id)) continue
    const writer=job.dispatch.writer ?? job.dispatch.id
    const key=writer+':'+job.artifact
    if (seen.has(key)) continue
    seen.add(key)
    try {
      guard()
      signal.throwIfAborted()
      await inspectArtifact(ctx,writer,job.artifact,signal,owner)
    } catch {
      turn.throwIfAborted()
      blockers.push({taskId:job.taskId,message:'交付版本或工作区已改变，需重新核实产物与验收。'})
    }
  }
  return blockers
}

// Only an opaque result crosses a handoff. Keep the failed observation
// on its owner's item as well, so that owner can diagnose it and retry.
const downstreamFailure=(itemId:string):Blocker=>({itemId,event:'handoff_changed',
  message:'接管交付的最新证据或授权未通过复核，请由接管方核实。'})

// The caller invokes confirm synchronously inside the write transaction.
// Never trust a prior run_check, a model-provided flag, or a cached green PR.
export async function finalReview(ctx:Manager,target:Target) {
  const turn=ctx.attempt.state.controller.signal
  const signal=AbortSignal.any([turn,AbortSignal.timeout(30_000)])
  signOff(ctx)
  const {db}=ctx.ws
  const invalid=()=>{
    turn.throwIfAborted()
    const message='交付记录、接管证据或授权已变更，请重新核实。'
    return {blockers:[{message}],confirm:()=>{throw new Error(message)}}
  }
  let plan:Inspection[]
  try { plan=inspectionPlan(ctx,target) } catch { return invalid() }
  const fingerprint=hash(plan)
  const subjects=plan.flatMap(({data})=>data.items)
  function record(issues:Blocker[],partial=false) {
    turn.throwIfAborted()
    signOff(ctx)
    const checkedAt=Date.now()
    db.transaction(()=>{
      for (const item of subjects) {
        if (itemDelivery(db,item.itemId,true).evidenceVersion!==item.evidenceVersion) continue
        const failure=issues.find(b=>(!b.itemId || b.itemId===item.itemId) &&
          (!b.taskId || deliveryTasks(db,item.itemId).some(t=>t.id===b.taskId)))
        // An incomplete preflight has no new verdict on other work, nor
        // can it clear a PR failure we never rechecked.
        if (partial && !failure) continue
        const preserve=partial && db.get('SELECT 1 FROM orchestration_verdicts WHERE itemId=? AND evidenceVersion=?',
          item.itemId,item.evidenceVersion)
        db.run(`INSERT INTO orchestration_verdicts(itemId,evidenceVersion,checkedAt,blocker) VALUES(?,?,?,?)
          ON CONFLICT(itemId) DO UPDATE SET evidenceVersion=excluded.evidenceVersion,
          checkedAt=excluded.checkedAt,blocker=excluded.blocker`,item.itemId,item.evidenceVersion,checkedAt,
          failure ? failure.event ?? (failure.taskId?'artifact_changed':'unverified') : '')
        if (preserve) continue
        db.run('DELETE FROM orchestration_pr_verdicts WHERE itemId=?',item.itemId)
        for (const issue of issues) if (issue.itemId===item.itemId && issue.pr && issue.event)
          db.run('INSERT INTO orchestration_pr_verdicts(itemId,pr,event) VALUES(?,?,?)',item.itemId,issue.pr,issue.event)
      }
    })
  }
  const blockers:Blocker[]=[]
  const privateFailures:Blocker[]=[]
  function guard() {
    turn.throwIfAborted()
    signOff(ctx)
    if (hash(downstreamOwners(ctx,target.itemIds))!==owners)
      throw new Error('接管交付或授权已变化。')
  }
  const owners=hash(plan.flatMap(p=>p.owner?[p.owner]:[]))
  const partial=plan.some(entry=>entry.data.blockers.length)
  for (const entry of plan) {
    const issues=partial ? entry.data.blockers : await inspect(ctx,entry,signal,guard)
    if (!issues.length) continue
    if (entry.owner) {
      privateFailures.push(...issues)
      blockers.push(downstreamFailure(entry.owner.origin))
    } else blockers.push(...issues)
  }
  function confirm() {
    turn.throwIfAborted()
    signOff(ctx)
    if (blockers.length) throw new Error(blockers[0]!.message)
    try {
      for (const {data,owner} of plan) for (const item of data.items) for (const check of item.checks)
        if (connected(ctx.ws,owner?.actorId ?? ctx.actorId)!==check.revision) throw new Error()
      if (hash(inspectionPlan(ctx,target))!==fingerprint) throw new Error()
    } catch { throw new Error('交付记录、接管证据或授权已更新，请重新核实。') }
  }
  if (!blockers.length) try { confirm() } catch { return invalid() }
  record([...blockers,...privateFailures],partial)
  return {blockers,confirm}
}

export async function beforeClose(ctx:Manager,itemId:string) {
  active(ctx)
  const {db}=ctx.ws
  const {itemIds,runs}=deliveryScope(ctx)
  if (itemIds.has(itemId) && unassignedWork(db,runs.map(r=>r.id)).length)
    throw new Error('仍有未关联的派发，请先核实所属事项。')
  const record=itemDelivery(db,itemId,true)
  if (!record.readyToClose || !record.handoff.count && !record.pullRequests.length && !deliveryTasks(db,itemId).length) return
  if (ctx.itemScope && ctx.itemScope!==itemId) throw new Error('请核实交付事项。')
  const result=await ctx.ws.accountOperation(finalReview(ctx,{itemIds:[itemId],runIds:[]}))
  if (result.blockers.length) result.confirm()
  return result.confirm
}
