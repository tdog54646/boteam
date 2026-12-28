import { z } from 'zod'
import { storedJson } from '../../shared/guards.mts'
import { pullRequest } from '../../shared/pull-request-ref.mts'
import { maxSteps } from '../workers/plan.mts'
import { confirmedReport, criteria, evidenceSource } from './acceptance.mts'
import { authority, body, hash, ref, type Manager } from './context.mts'
import { deliveryChecks, snapshotPasses, taskOutcome } from './delivery.mts'
import { githubProof, inspectArtifact, inspectPr } from './final-review.mts'
import { runItem } from './items.mts'
import { connected } from './pr-identity.mts'
import type { Task } from './store.mts'

export const prerequisites=z.array(z.discriminatedUnion('kind',[
  z.strictObject({kind:z.literal('accepted'),taskId:ref}),
  z.strictObject({kind:z.literal('version'),taskId:ref,version:ref.optional()}),
  z.strictObject({kind:z.literal('pr'),pr:body(320),event:z.enum(['ci_passed','merged']),
    head:z.string().regex(/^[0-9a-f]{40}$/).optional()}),
])).min(1).max(maxSteps)
type Condition=z.output<typeof prerequisites>[number]
type Pr=Extract<Condition,{kind:'pr'}>

function observation(ctx:Manager,task:Task,condition:Pr) {
  const itemId=runItem(ctx,task.runId)
  if (!itemId || !ctx.ws.db.get(`SELECT 1 FROM bot_items WHERE id=? AND botId=? AND chatId=?`,
      itemId,ctx.actorId,ctx.chatId)) return
  const check=deliveryChecks(ctx.ws.db,itemId).find(p=>p.pr===condition.pr)
  if (!check || check.purpose==='unconfirmed' || condition.event==='merged' && check.purpose!=='merge') return
  const merge=condition.event==='merged'
  const observed=check.event==='merged' || !merge && (check.event==='ci_passed' || check.event==='waiting' && !!check.milestone)
  const expected=check.expected
  const passed=!!expected && observed && (!condition.head || condition.head===expected.head) &&
    (!check.head || check.head===expected.head) && snapshotPasses(expected,merge)
  return {...check,passed,purpose:merge?'merge':'delivery'}
}

// The task graph is immutable. A typed task dependency also becomes an
// ordinary edge, so the scheduler and the worker receive the same inputs.
export function registerConditions(ctx:Manager,task:Task,conditions:Condition[]) {
  const {db}=ctx.ws
  const keys=new Set<string>()
  const stored=conditions.map(condition=>{
    let key:string
    if (condition.kind==='pr') {
      const pr=pullRequest(condition.pr)?.ref
      if (!pr || !observation(ctx,task,{...condition,pr}))
        throw new Error('请先在本计划的事项上关联同一仓库的交付 PR，确认停止点涵盖该事件。')
      condition={...condition,pr}
      key='pr:'+pr
    } else {
      if (!criteria(db,condition.taskId)) throw new Error('依赖验收或版本时，上游任务必须已登记验收标准。')
      key='task:'+condition.taskId
    }
    if (keys.has(key)) throw new Error('不能为同一交付重复指定条件。')
    keys.add(key)
    return condition
  })
  db.run('INSERT INTO orchestration_conditions(taskId,conditions) VALUES(?,?)',task.id,JSON.stringify(stored))
}

function facts(ctx:Manager,task:Task) {
  const {db}=ctx.ws
  const row=db.get<{conditions:string}>('SELECT conditions FROM orchestration_conditions WHERE taskId=?',task.id)
  if (!row) return []
  return prerequisites.parse(storedJson(row.conditions)).map(condition=>{
    if (condition.kind==='pr') {
      const check=observation(ctx,task,condition)
      return {condition,check,met:!!check?.passed}
    }
    const dep=db.required<Task>(`SELECT t.* FROM orchestration_tasks t JOIN orchestration_dependencies e
      ON e.dependencyId=t.id WHERE e.taskId=? AND t.runId=? AND t.id=?`,task.id,task.runId,condition.taskId)
    const job=db.get<{id:string;artifact:string|null}>(`SELECT j.id,j.artifact FROM orchestration_dispatches d
      JOIN worker_jobs j ON j.id=d.id WHERE d.taskId=? ORDER BY d.rowid DESC LIMIT 1`,dep.id)
    const met=!!job && !!criteria(db,dep.id) && taskOutcome(db,dep)==='succeeded' &&
      (condition.kind==='accepted' || !!job.artifact && (!condition.version || condition.version===job.artifact))
    return {condition,job,met}
  })
}

export function conditionView(ctx:Manager,task:Task) {
  return facts(ctx,task).map(({condition,met,check,job})=>({...condition,met,
    observed:check?.event,observedHead:check?.expected?.head,dispatchId:job?.id,observedVersion:job?.artifact}))
}

// Read remote checks and the actual delivered files after approvals. Re-read
// the ledger in the same transaction as the dispatch or manual completion.
export async function verifyConditions(ctx:Manager,task:Task) {
  const original=facts(ctx,task)
  if (!original.length) return
  const turn=ctx.attempt.state.controller.signal
  const signal=AbortSignal.any([turn,AbortSignal.timeout(30_000)])
  const confirmations:(()=>void)[]=[]
  for (const {condition,check,job,met} of original) {
    if (!met) throw new Error('任务外部依赖尚未满足。')
    if (check) {
      try {
        if (await inspectPr(ctx,check,signal)) throw new Error('PR 已改变。')
      } catch {
        turn.throwIfAborted()
        throw new Error('PR 依赖的提交、检查或授权已发生变化。')
      }
      confirmations.push(()=>{
        if (connected(ctx.ws,ctx.actorId)!==check.revision) throw new Error('PR 依赖授权已变更。')
      })
    } else if (job) {
      const digest=confirmedReport(ctx,condition.taskId,job.id)
      if (job.artifact) await inspectArtifact(ctx,job.id,job.artifact,signal)
      if (evidenceSource(ctx.ws.db,condition.taskId)==='github') confirmations.push(await githubProof(ctx,job.id))
      confirmations.push(()=>{
        if (confirmedReport(ctx,condition.taskId,job.id)!==digest) throw new Error('依赖验收记录已更新。')
      })
    } else throw new Error('缺少依赖记录。')
  }
  return ()=>{
    authority(ctx)
    signal.throwIfAborted()
    if (hash(facts(ctx,task))!==hash(original)) throw new Error('任务依赖已变更。')
    for (const confirm of confirmations) confirm()
  }
}
