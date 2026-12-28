import { createHash } from 'node:crypto'
import { z } from 'zod'
import { isRecord, storedJson } from '../../shared/guards.mts'
import type { AgentApprove, HostTool } from '../adapters/types.mts'
import { collaboration } from '../collaboration.mts'
import { redact } from '../native.mts'
import type { DelegationScope, DelegationTools, TurnAttempt } from '../workspace-types.mts'
import { assertActive, supervisor, verifyDispatch } from '../workers/access.mts'
import { dispatchFor, type Job, type WorkerContext } from '../workers/store.mts'
import type { Mail } from './store.mts'
import type { ManagerRole } from './instructions.mts'

export interface Manager {
  ws: WorkerContext
  attempt: TurnAttempt
  cwd: string
  rootId: string
  actorId: string
  chatId: string
  binding: string
  role: ManagerRole
  observed: Map<string,string>
  itemScope?:string
  job?: Job
  question?: Mail
  approve: AgentApprove
  directory(bind?: DelegationScope['bindRequest']): DelegationTools | undefined
  pending: Map<string,{digest:string;result:Promise<unknown>}>
}

export const ref = z.string().trim().min(1).max(160).refine(v=>!v.includes('\0'))
export const body = (max=6000) => z.string().trim().min(1).max(max).refine(v=>!v.includes('\0')).transform(v=>redact(v))
export const request = {requestId:ref.optional()}
export const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export function transferStopped(ctx:Manager) {
  return !!ctx.ws.db.get(`SELECT 1 FROM orchestration_handoffs h JOIN orchestration_messages m ON m.id=h.messageId
    JOIN orchestration_handoffs upstream ON upstream.goalId=h.goalId AND upstream.rowid<=h.rowid
    JOIN bot_items s ON s.id=upstream.sourceItem
    WHERE m.rootId=? AND m.recipient=? AND s.status IN ('done','canceled')`,ctx.rootId,ctx.actorId)
}

export function active(ctx: Manager) {
  const {ws,attempt,cwd} = ctx
  const {task}=attempt
  assertActive(ws,attempt,cwd)
  const chain=collaboration(ws.db,task.id)
  if (!chain?.policy.manager || chain.rootId!==ctx.rootId || chain.actorId!==task.bot.id ||
      chain.policy.manager.deadline<=Date.now()) throw new Error('编排请求已过期或身份已变更。')
  if (transferStopped(ctx)) throw new Error('原交付已关闭或取消，接管授权失效。')
  if (ctx.itemScope && (chain.policy.itemScope!==ctx.itemScope || chain.policy.initiator!==ctx.actorId ||
      !ws.db.get(`SELECT 1 FROM collaboration_turns c JOIN tasks t ON t.id=c.taskId
        JOIN bot_items i ON i.id=t.chatItemId JOIN bot_item_events e ON e.taskId=t.id AND e.itemId=i.id
        WHERE c.rootId=? AND c.kind='initial' AND t.botId=? AND i.botId=t.botId AND t.chatId=? AND i.chatId=t.chatId
          AND e.kind='comment' AND e.actor='user' AND i.id=?`,ctx.rootId,ctx.actorId,ctx.chatId,ctx.itemScope)))
    throw new Error('原事项或评论来源已失效。')
  if (task.managed) {
    const dispatch=dispatchFor(ws.db,task.id)
    if (!dispatch) throw new Error('执行回合已失效。')
    verifyDispatch(ws,dispatch,task)
  }
  if (!task.bot.ordinary) supervisor(ws,task.chatId,task.bot.id,task.account)
  return chain
}

// Even a valid MCP connection is only a handle to the live native turn.
// Re-read ownership, scope and preferences at each write, after any await.
export function authority(ctx: Manager, spend=false, peerMessage=false) {
  const {ws,attempt:{task}}=ctx
  const chain=active(ctx)
  const principal = ctx.job && task.managed!=='answer' ?
    collaboration(ws.db,ws.db.required<{coordinatorId:string}>('SELECT coordinatorId FROM worker_batches WHERE id=?',ctx.job.batchId).coordinatorId)
    : chain
  if (!principal?.proactive || chain.policy.blocked || spend && chain.blocked)
    throw new Error('主动委派已关闭、禁止联系或本次协作预算不足。')
  if (ctx.role==='worker') {
    if (!ctx.job || task.managed==='answer' || !ws.db.get(`SELECT 1 FROM worker_jobs
        WHERE id=? AND activeTaskId=? AND state='running' AND json_extract(spec,'$.allowChildren')=1`,ctx.job.id,task.id))
      throw new Error('未授权此 Worker 继续分工。')
  } else if (ctx.role==='question') {
    if (!ctx.question || ctx.question.recipient!==ctx.actorId) throw new Error('咨询授权失效。')
  } else if (peerMessage && (ctx.role==='participant' || ctx.role==='relay')) {
    if (!chain.peer && !(ctx.role==='participant' && chain.kind==='initial' && chain.ownerId===ctx.actorId))
      throw new Error('当前群内协作授权已失效。')
  } else if (!['coordinator','handoff'].includes(ctx.role) || chain.ownerId!==task.bot.id)
    throw new Error('只有已核实的负责人可以继续调度。')
  if (ws.db.get(`SELECT 1 FROM orchestration_messages WHERE sourceId=? AND type='handoff'`,task.id))
    throw new Error('本轮已申请移交责任，请等待接管结果。')
  return chain
}

export function tool<T extends z.ZodType>(ctx: Manager, name: string, description: string, schema: T,
    call: (args: z.output<T>)=>unknown): HostTool {
  const inputSchema=z.toJSONSchema(schema,{io:'input',target:'draft-7'})
  delete inputSchema.$schema
  return {
    definition:{name,description,inputSchema},
    call:args=>ctx.ws.accountOperation(Promise.resolve().then(()=>{
      active(ctx)
      const parsed=schema.safeParse(args)
      if (!parsed.success) {
        const issue=parsed.error.issues[0]
        throw new Error('请核对 '+name+' 的参数 '+(issue?.path.join('.') || '及允许的字段')+'。')
      }
      return call(parsed.data)
    })),
  }
}

export function receipt(ctx: Manager, id: string, digest?: string) {
  const hit=ctx.ws.db.get<{sourceId:string;receipt:string;digest:string;operation:string;createdAt:number}>(`SELECT sourceId,receipt,digest,operation,createdAt
    FROM orchestration_requests WHERE rootId=? AND actorId=? AND requestId=? AND chatId=? AND binding=?`,
    ctx.rootId,ctx.actorId,id,ctx.chatId,ctx.binding)
  if (!hit) return
  if ((ctx.attempt.task.managed==='answer' || ctx.question) && hit.sourceId!==ctx.attempt.task.id) {
    if (digest) throw new Error('该请求编号已用于其他回合。')
    return
  }
  if (digest && digest!==hit.digest) throw new Error('该请求编号已用于不同的参数或操作。')
  const value=storedJson(hit.receipt)
  if (!isRecord(value)) throw new Error('回执损坏，请核实实际工作状态。')
  return {requestId:id,operation:hit.operation,createdAt:hit.createdAt,receipt:value}
}

export interface Request {
  id: string
  save(result: object): Record<string,unknown>
}

// The transport id can change on reconnect. Zod's strict objects have already
// canonicalized key order. Serialize concurrent replays as well as durable ones.
// The caller must invoke save inside the transaction that makes work visible.
export function once(ctx: Manager, operation: string, args: {requestId?:string}, execute: (op: Request)=>unknown) {
  const {requestId,...params}=args
  const sourceId=ctx.attempt.task.id
  // A resumed worker keeps its thread and actor ID. An old report for the
  // same text must never acknowledge a new attempt on that thread.
  const digest=hash(ctx.job ? [operation,params,ctx.job.id,sourceId] : [operation,params])
  // Repeating an identical plan on the host's decision reminder is a
  // replay, not a second plan. Only reuse the immediately preceding
  // creation receipt for this owner, current Run and still-pending step.
  if (!requestId && ctx.attempt.task.managed==='summary' && (operation==='run_create' || operation==='task_create')) {
    const existing=ctx.ws.db.get<{requestId:string}>(`SELECT q.requestId FROM worker_batches b
      JOIN orchestration_followups f ON f.batchId=b.id AND f.kind='decision'
      JOIN orchestration_requests q ON q.sourceId=b.parentTaskId AND q.rootId=b.rootId
      JOIN orchestration_runs r ON r.rootId=q.rootId AND r.current=1 AND r.actorId=q.actorId
        AND r.chatId=q.chatId AND r.binding=q.binding AND json_valid(q.receipt)
        AND json_extract(q.receipt,'$.runId')=r.id
      WHERE b.resumeTaskId=? AND b.rootId=? AND q.actorId=? AND q.chatId=? AND q.binding=?
        AND q.operation=? AND q.digest=? AND (q.operation='run_create' OR EXISTS(
          SELECT 1 FROM orchestration_tasks t WHERE t.runId=r.id AND t.id=json_extract(q.receipt,'$.taskId')
            AND t.state='pending' AND NOT EXISTS(SELECT 1 FROM orchestration_dispatches d WHERE d.taskId=t.id)))`,
      sourceId,ctx.rootId,ctx.actorId,ctx.chatId,ctx.binding,operation,digest)
    if (existing) {
      authority(ctx)
      return receipt(ctx,existing.requestId,digest)?.receipt
    }
  }
  const id=requestId ?? hash([sourceId,digest])
  const saved=receipt(ctx,id,digest)
  if (saved) return saved.receipt
  const current=ctx.pending.get(id)
  if (current) {
    if (digest!==current.digest) throw new Error('该请求编号正在用于不同的操作。')
    return current.result
  }
  const result=Promise.resolve().then(()=>{
    active(ctx)
    return execute({id,save:out=>{
      active(ctx)
      // Return exactly the JSON the reconnect path will see, including
      // nested SQLite rows and absent optional fields.
      const encoded=JSON.stringify({...out,requestId:id})
      const response=storedJson(encoded)
      if (!isRecord(response)) throw new Error('无法记录有效的编排回执。')
      ctx.ws.db.run(`INSERT INTO orchestration_requests(rootId,sourceId,actorId,chatId,binding,requestId,operation,digest,receipt,createdAt)
        VALUES(?,?,?,?,?,?,?,?,?,?)`,ctx.rootId,sourceId,ctx.actorId,ctx.chatId,ctx.binding,id,operation,digest,
        encoded,Date.now())
      return response
    }})
  }).finally(()=>ctx.pending.delete(id))
  ctx.pending.set(id,{digest,result})
  return result
}

export function update(ctx: Manager, operation: string, args: {requestId?:string}, apply: ()=>object) {
  return once(ctx,operation,args,op=>ctx.ws.db.transaction(()=>{
    authority(ctx)
    return op.save(apply())
  }))
}
