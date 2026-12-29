import type { AgentApprove, HostTool } from '../adapters/types.mts'
import { botPolicy, collaboration } from '../collaboration.mts'
import type { DelegationScope, DelegationTools, TurnAttempt } from '../workspace-types.mts'
import { accountBinding } from '../workers/access.mts'
import { maxDepth } from '../workers/plan.mts'
import { batchFor, dispatchFor, jobFor, jobsFor, specsFor, type WorkerContext } from '../workers/store.mts'
import { z } from 'zod'
import { handoffReport, handoffReview, reportTarget } from './handoffs.mts'
import { focus, goalFor, requestScopeTool, retainScope } from './scope.mts'
import { constraintTool } from './constraints.mts'
import { signOff } from './sign-off.mts'
import { boardTools, checkedRun, completionNotice, runCheck } from './board.mts'
import { coordinate, coordinatorTools } from './coordinator.mts'
import { workerViews } from './controls.mts'
import { tool, transferStopped, type Manager } from './context.mts'
import { currentWork, discoveryTools, guideTool } from './directory.mts'
import { managerInstructions, type ManagerRole } from './instructions.mts'
import { beforeClose } from './final-review.mts'
import { startTool } from './launch.mts'
import { returnItems } from './items.mts'
import { followRepairs, prTools } from './pr-watches.mts'
import { answeredQuestions, inboxTools, incoming, replyTool, reportingTools, sendTool, verifyReply } from './messages.mts'
import { questionFor } from './store.mts'

export async function projectManager(ws: WorkerContext, attempt: TurnAttempt, cwd: string, eligible: boolean,
    directory: (bind?: DelegationScope['bindRequest'],itemId?:string)=>DelegationTools|undefined, approve: AgentApprove) {
  const {task}=attempt
  const {id,bot,account,chatId,managed}=task
  const chain=collaboration(ws.db,id)
  if (!chain?.policy.manager) return
  const {db}=ws
  const dispatch=managed && dispatchFor(db,id)
  const job=dispatch && dispatch.jobId ? jobFor(db,dispatch.jobId) : undefined
  const question=questionFor(db,id)
  const role: ManagerRole=managed==='answer' ? 'answer' : job ? 'worker' :
    chain.kind==='relay' ? 'relay' : question ? 'question' : chain.kind==='handoff' ? 'handoff' :
    chain.kind==='initial' && !chain.ownerId ? 'participant' :
    chain.ownerId===bot.id && (chain.kind==='initial' || chain.kind==='return') ? 'coordinator' : 'summary'
  const ctx: Manager={ws,attempt,cwd,actorId:bot.id,chatId,rootId:chain.rootId,binding:accountBinding(account),role,
    itemScope:role==='coordinator' && chain.policy.initiator===bot.id ? chain.policy.itemScope : undefined,
    job,question,directory,approve,pending:new Map(),observed:new Map()}
  const delivery=question ?? incoming(ctx)
  if (question || chain.kind==='question' || chain.kind==='handoff') {
    if (!delivery || delivery.rootId!==chain.rootId || delivery.recipient!==bot.id ||
        delivery.targetBinding!==ctx.binding || !managed && delivery.type!==chain.kind)
      throw new Error('当前消息与受邀成员或绑定账号不匹配。')
  }
  const tools: HostTool[]=[]
  const enabled=eligible && ws.adapters[account.provider]?.managerTools && !account.gatewayUrl && !account.gateway
  const allowed=chain.proactive && !chain.policy.blocked && chain.policy.manager.deadline>Date.now()
  const worker=chain.policy.worker
  const launch=worker && !worker.reuseOnly && !chain.blocked
  if ((managed || question) && !enabled) throw new Error('本回合无法核验编排工具，请检查执行器和授权。')
  const reportOnly=!!chain.policy.reportOnly
  if (reportOnly) {
    if (enabled && allowed && ctx.itemScope && role==='coordinator')
      tools.push(tool(ctx,'orchestration_run_check','核对原接管事项和移交状态。',z.strictObject({}),()=>checkedRun(ctx)))
  } else if (managed==='answer') tools.push(replyTool(ctx))
  else if (job) {
    tools.push(...reportingTools(ctx))
    const spec=specsFor(jobsFor(db,job.batchId)).get(job.key)
    if (launch && spec?.allowChildren && job.depth<maxDepth && chain.remaining &&
        collaboration(db,batchFor(db,job.batchId).coordinatorId)?.proactive) {
      tools.push(...boardTools(ctx).filter(t=>t.definition.name!=='orchestration_task_update'),
        ...workerViews(ctx).filter(t=>['orchestration_worker_list','orchestration_worker_show','orchestration_worker_read'].includes(t.definition.name)),
        startTool(ctx))
    }
  } else if (question) {
    tools.push(replyTool(ctx))
    if (allowed && launch && !managed && question.dispatchId) tools.push(startTool(ctx))
  } else if (enabled && allowed && chain.peer && (role==='participant' || role==='relay')) {
    tools.push(...discoveryTools(ctx).filter(t=>['bot_list','bot_chats'].includes(t.definition.name)),sendTool(ctx))
  } else if (enabled && allowed && (role==='coordinator' || role==='handoff')) {
    tools.push(...discoveryTools(ctx),sendTool(ctx),...boardTools(ctx),...workerViews(ctx))
    if (role==='coordinator' && chain.kind==='initial' && !managed) tools.push(constraintTool(ctx))
    if (launch && managed!=='progress') tools.push(...coordinatorTools(ctx))
    if (managed!=='progress' && !chain.policy.readOnly && !chain.policy.reviewers?.includes(bot.id))
      tools.push(...prTools(ctx))
    if (launch && !chain.policy.reviewers?.includes(bot.id)) tools.push(startTool(ctx))
  }
  const prior=enabled && allowed && !reportOnly ? await currentWork(ctx,chain) : undefined
  const goal=enabled && allowed && ['summary','handoff','coordinator'].includes(role) ? goalFor(ctx) : undefined
  if (!reportOnly && tools.length) tools.push(guideTool(ctx),...inboxTools(ctx))
  if (role==='summary' && goal && !goal.receiving && chain.kind==='return') {
    tools.push(tool(ctx,'orchestration_run_check','核对本人的原交付、接管结果和剩余验收义务。',z.strictObject({}),()=>{
      signOff(ctx)
      return checkedRun(ctx)
    }),handoffReview(ctx))
  }
  if (ctx.continuity && !managed && chain.kind==='initial') tools.push(requestScopeTool(ctx))
  if (role==='coordinator' && !reportOnly && !managed && !chain.policy.readOnly &&
      (goal && !goal.receiving || ctx.continuity?.itemIds.some(id=>db.get('SELECT 1 FROM orchestration_handoffs WHERE sourceItem=?',id))))
    tools.push(handoffReview(ctx))
  const submission=goal && managed!=='progress' ? reportTarget(ctx) : undefined
  if ((submission || ctx.continuity?.itemIds.some(id=>db.get('SELECT 1 FROM orchestration_handoffs WHERE recipientItem=?',id))) && !chain.policy.readOnly && !chain.policy.reviewers?.includes(bot.id)) tools.push(handoffReport(ctx))
  const responsibility=role==='participant'?'own_part':
    role==='coordinator' || role==='handoff'?'delivery':role==='summary'?'sign_off':undefined
  const facts={role,responsibility,goal,requireReport:submission ? !!submission.requireReport && !submission.sent : undefined,itemScope:ctx.itemScope,group:chain.policy.group,remaining:chain.remaining,readOnly:chain.policy.readOnly || !!chain.policy.reviewers?.includes(bot.id),
    ...prior,
    readOnlyReviewers:chain.policy.reviewers,workersReadOnly:worker?.readOnly,reuseOnly:worker?.reuseOnly,concurrency:worker?.concurrency,
    excluded:chain.policy.excluded,autoRelay:chain.relay,agent:worker?.provider || account.provider,
    messageId:delivery?.id,artifactFrom:question?.dispatchId ?? undefined,
    answeredQuestions:enabled && allowed && chain.kind==='return' ? answeredQuestions(ctx).length || undefined : undefined,
    unfinished:enabled && allowed && (role==='coordinator' || role==='handoff') && chain.kind!=='initial' ?
      runCheck(ctx).unfinished.slice(0,16) : undefined,
    wake:managed || chain.kind}
  return {
    focusItem:enabled && allowed ? (id:string)=>focus(ctx,id) : undefined,
    beforeClose:enabled && allowed ? (id:string)=>beforeClose(ctx,id) : undefined,
    itemTool:managed && role==='coordinator' && enabled && allowed ? returnItems(ctx,chain) : undefined,
    tools:tools.length?tools:undefined,required:tools.length>0,instructions:'',
    managerInstructions:managerInstructions(reportOnly?'report':role,tools.map(t=>t.definition.name),managed==='progress',
      job ? undefined : botPolicy(db,bot.id))+'\n本轮主机上下文 '+JSON.stringify(facts),
    verify:async()=>{
      if (transferStopped(ctx)) return '原事项已关闭或取消，接管已停止。'
      verifyReply(ctx)
      if (enabled && allowed) {
        retainScope(ctx)
        if (goal && chain.kind==='handoff') focus(ctx,goal.itemId)
        if (reportOnly) return completionNotice(ctx)
        await followRepairs(ctx)
        return coordinate(ctx)
      }
      return undefined
    },
  }
}
