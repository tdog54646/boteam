import { sameWork } from '../../shared/work-references.mts'
import { verifyProjectFolder } from '../workers/access.mts'
import { recordHint } from './associations.mts'
import { authority, type Manager } from './context.mts'
import { workHistory } from './directory.mts'
import { writeScope } from './executors.mts'
import { connected, resolveDelivery } from './pr-identity.mts'
import { project } from './projects.mts'
import { deliveryScope } from './scope.mts'

export function checkWorkPr(workRef?:string|null,pr?:string) {
  if (pr && workRef?.startsWith('pr:') && !sameWork('pr:'+pr,workRef))
    throw new Error('该 PR 与此 Worker 的原始工作标识不符。')
}

export async function inspectWorkerPr(ctx:Manager,dispatchId:string,requested?:string) {
  const {ws}=ctx
  const revision=connected(ws,ctx.actorId)
  const {source,sourceIdentity,main}=await project(ctx,undefined,dispatchId)
  const check=(target?:string)=>{
    const live=authority(ctx)
    if (ctx.job || live.policy.readOnly || live.policy.reviewers?.includes(ctx.actorId))
      throw new Error('没有本次 PR 核实权限。')
    verifyProjectFolder(ws.db,dispatchId,ctx.chatId,source,main.source)
    const work=workHistory(ctx,source,sourceIdentity,dispatchId)[0]
    if (connected(ws,ctx.actorId)!==revision || !work?.canContinue || work.status!=='succeeded')
      throw new Error('需要当前项目中可核验的最新 Worker 交付。')
    checkWorkPr(work.workRef,target)
  }
  check(requested)
  const match=await resolveDelivery(ws,ctx.actorId,revision,ctx.attempt.state.controller.signal,dispatchId,requested)
  check(match.pr)
  if (!match.local) throw new Error('目录工作没有可核验的 GitHub 仓库。')
  return {...match,local:match.local,confirm:()=>check(match.pr)}
}

// Discovery is opt-in. A match is only a proposal, pinning a Worker
// delivery later repeats all remote and local checks.
export async function discoverPrs(ctx:Manager,runId?:string) {
  const {db}=ctx.ws
  const verify=()=>{
    const chain=authority(ctx)
    if (ctx.job || chain.policy.reviewers?.includes(ctx.actorId) || !writeScope(ctx,chain)) throw new Error('不能核实本轮交付。')
  }
  verify()
  const runs=deliveryScope(ctx,runId).runs.map(r=>r.id)
  const targets=db.all<{dispatchId:string;runId:string}>(`SELECT h.dispatchId,t.runId FROM orchestration_report_heads h
    JOIN orchestration_dispatches d ON d.id=h.dispatchId JOIN orchestration_tasks t ON t.id=d.taskId
    JOIN worker_jobs j ON j.id=d.id WHERE j.state='succeeded' AND t.runId IN (SELECT value FROM json_each(?))
    AND NOT EXISTS(SELECT 1 FROM orchestration_worker_prs p WHERE p.dispatchId=d.id)
    AND NOT EXISTS(SELECT 1 FROM orchestration_pr_hints h2 WHERE h2.dispatchId=d.id AND h2.origin='workspace')
    AND d.rowid=(SELECT max(rowid) FROM orchestration_dispatches WHERE taskId=t.id)
    ORDER BY h.rowid DESC LIMIT 8`,JSON.stringify(runs))
  const unresolved:string[]=[]
  for (const target of targets) {
    try {
      const match=await inspectWorkerPr(ctx,target.dispatchId)
      verify()
      match.confirm()
      if (!deliveryScope(ctx,runId).runs.some(r=>r.id===target.runId)) throw new Error('交付范围已变更。')
      recordHint(db,target.dispatchId,'workspace',match.pr)
    } catch {
      ctx.attempt.state.controller.signal.throwIfAborted()
      verify()
      unresolved.push(target.dispatchId)
    }
  }
  return {examined:targets.length,unresolved}
}
