import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { storedJson } from '../../shared/guards.mts'
import { assertActive } from '../workers/access.mts'
import { identity } from '../workers/directory.mts'
import { maxSteps } from '../workers/plan.mts'
import { completionNotice, findTask, runCheck } from './board.mts'
import { active, authority, body, hash, once, ref, request, tool, update, type Manager } from './context.mts'
import { reportTarget } from './handoffs.mts'
import { launch } from './launch.mts'
import { findRun, plannedStep } from './runs.mts'
import type { Database } from '../database.mts'

const plan=z.array(plannedStep).min(1).max(maxSteps)

export function coordinatorTools(ctx:Manager) {
  const {db}=ctx.ws
  function save(runId:string|undefined, steps:z.output<typeof plan>, paused?:string) {
    const run=findRun(ctx,runId)
    if (new Set(steps.map(s=>s.taskId)).size!==steps.length) throw new Error('不能重复指定任务。')
    for (const step of steps) {
      const task=findTask(ctx,step.taskId,run.id)
      if (task.state!=='pending' || db.get('SELECT 1 FROM orchestration_dispatches WHERE taskId=?',task.id))
        throw new Error('只可安排尚未启动的任务。')
    }
    db.run(`INSERT INTO orchestration_coordination(runId,rootId,sourceId,steps,paused) VALUES(?,?,?,?,?)
      ON CONFLICT(runId) DO UPDATE SET rootId=excluded.rootId,sourceId=excluded.sourceId,
      steps=excluded.steps,paused=excluded.paused`,run.id,ctx.rootId,ctx.attempt.task.id,JSON.stringify(steps),paused ?? null)
    return {runId:run.id,steps,paused:paused ?? null,next:paused?'report_blocker':'end_turn'}
  }
  return [
    tool(ctx,'orchestration_run_start','接管本次 Run 中指定的只读步骤。按依赖自动启动，交付验收与决策仍由你处理。登记后结束回合，不重复派工。',
      z.strictObject({runId:ref.optional(),steps:plan,...request}),args=>update(ctx,'run_start',args,()=>{
        const chain=authority(ctx,true)
        if (!chain.policy.worker || chain.policy.reviewers?.includes(ctx.actorId)) throw new Error('不能自动派发 Worker。')
        return save(args.runId,args.steps)
      })),
    tool(ctx,'orchestration_run_pause','明确暂缓未派出的步骤并记录原因，不中断在途任务。恢复时重新指定 run_start 或手动派工。',
      z.strictObject({runId:ref.optional(),reason:body(500),...request}),
      args=>update(ctx,'run_pause',args,()=>save(args.runId,[],args.reason))),
  ]
}

export type WakeSource={rootId:string;sourceId:string;actorId:string;chatId:string;binding:string;threadId:string;cwd:string;identity:string;deadline:number}

// Use the existing durable scheduler. It revalidates the account and thread,
// waits for the parent to commit, and only recovers an unstarted reservation.
export function reserveFollowUp(db:Database, source:WakeSource, kind:string, key:string, detail:string) {
  const batchId=randomUUID()
  db.run(`INSERT INTO worker_batches(id,rootId,parentTaskId,coordinatorId,chatId,actorId,threadId,binding,
    cwd,identity,request,state,deadline) VALUES(?,?,?,?,?,?,?,?,?,?,'[]','waiting',?)`,
    batchId,source.rootId,source.sourceId,source.sourceId,source.chatId,source.actorId,source.threadId,source.binding,
    source.cwd,source.identity,source.deadline)
  db.run('INSERT INTO orchestration_followups(batchId,rootId,kind,eventKey,detail) VALUES(?,?,?,?,?)',
    batchId,source.rootId,kind,key,detail)
  return batchId
}

interface Schedule {runId:string;steps:string;paused:string|null}
function schedules(ctx:Manager) {
  return ctx.ws.db.all<Schedule>(`SELECT c.runId,c.steps,c.paused FROM orchestration_coordination c
    JOIN orchestration_runs r ON r.id=c.runId AND r.rootId=c.rootId
    JOIN tasks t ON t.id=c.sourceId AND t.botId=r.actorId AND t.chatId=r.chatId
    WHERE c.rootId=? AND r.binding=? AND r.actorId=? AND r.chatId=? AND t.verifiedKey<>''
      AND (t.status='done' OR (t.id=? AND t.status='running'))`,
    ctx.rootId,ctx.binding,ctx.actorId,ctx.chatId,ctx.attempt.task.id)
}

// Each native turn can own one return lane. If a sibling PR is still
// pending when another wakes the lead, carry only that pending observation
// to the next authenticated lane. Never re-arm a delivered event.
async function carryWatches(ctx:Manager) {
  const {ws:{db},attempt:{task}}=ctx
  if (task.managed!=='summary' || ctx.role!=='coordinator') return
  const pending=()=>db.all<{watchId:string;expiresAt:number}>(`SELECT w.watchId,w.expiresAt
    FROM orchestration_pr_watches w JOIN worker_batches b ON b.id=w.batchId
    WHERE b.rootId=? AND b.chatId=? AND b.actorId=? AND b.binding=? AND b.state IN ('returning','closed')
      AND w.event IS NULL`,ctx.rootId,ctx.chatId,ctx.actorId,ctx.binding)
  if (!pending().length) return
  const inode=await identity(ctx.cwd)
  db.transaction(()=>{
    const live=authority(ctx)
    const waiting=pending()
    if (!waiting.length || !live.policy.manager) return
    const existing=db.get<{id:string;kind:string|null}>(`SELECT b.id,f.kind FROM worker_batches b
      LEFT JOIN orchestration_followups f ON f.batchId=b.id WHERE b.parentTaskId=?`,task.id)
    if (existing && existing.kind!=='pr') return
    const deadline=Math.max(...waiting.map(w=>w.expiresAt))+60_000
    const batch=existing?.id ?? reserveFollowUp(db,{rootId:ctx.rootId,sourceId:task.id,actorId:ctx.actorId,chatId:ctx.chatId,
      binding:ctx.binding,threadId:assertActive(ctx.ws,ctx.attempt,ctx.cwd),cwd:ctx.cwd,identity:inode,deadline},'pr',task.id,'')
    db.run('UPDATE worker_batches SET deadline=max(deadline,?) WHERE id=?',deadline,batch)
    for (const w of waiting) db.run('UPDATE orchestration_pr_watches SET batchId=? WHERE watchId=? AND event IS NULL',batch,w.watchId)
  })
}

// Reconcile only after a verified decision or a real result. No timer polls
// the model. A Run resumed by a new user request needs a new election.
export async function coordinate(ctx:Manager) {
  // Let a real event release its elected steps before reserving the next
  // observation. When a worker owns the return, its summary carries any
  // remaining watches. There is still only one return per native turn.
  const notice=await reconcile(ctx)
  await carryWatches(ctx)
  return notice
}

async function reconcile(ctx:Manager) {
  const {ws:{db},attempt:{task}}=ctx
  if ((ctx.role==='coordinator' || ctx.role==='handoff') && db.get(
    "SELECT 1 FROM worker_batches WHERE parentTaskId=? AND state='waiting'",task.id)) {
    const waiting=runCheck(ctx).pullRequests.filter(p=>p.event==='waiting')
    return waiting.length ? '已登记 PR 等待，正在跟进 '+waiting.map(p=>p.pr).join('、')+'。' :
      '已安排执行，等待 Worker 回报后继续核对。'
  }
  if (ctx.role==='coordinator' || ctx.role==='handoff') {
    const contact=db.get<{type:string}>(
      "SELECT type FROM orchestration_messages WHERE sourceId=? AND type IN ('question','handoff')",task.id)
    if (contact) return contact.type==='handoff'?'已发出移交请求，等待接管结果。':'已发出咨询，等待成员答复。'
  }
  const notice=await completionNotice(ctx)
  if (!notice || ctx.role!=='coordinator' && ctx.role!=='handoff' || !ctx.attempt.state.verified) return notice
  const chain=active(ctx)
  if (!chain.policy.manager || !chain.proactive || chain.blocked || chain.ownerId!==ctx.actorId) return notice
  const config=schedules(ctx)
  // Historical inspection adds evidence to the answer, never a wake or
  // an election. Only explicitly bound runs can spend the current budget.
  const check=runCheck(ctx)
  const open=check.unfinished.filter(t=>!config.some(c=>c.runId===t.runId && c.paused) &&
    db.get('SELECT 1 FROM orchestration_runs WHERE id=? AND rootId=?',t.runId,ctx.rootId))
  let started=0
  for (const schedule of config) {
    if (schedule.paused) continue
    for (const step of plan.parse(storedJson(schedule.steps))) {
      if (!open.some(t=>t.runId===schedule.runId && t.taskId===step.taskId && t.status==='ready')) continue
      const args={...step,runId:schedule.runId,requestId:'auto-'+hash([ctx.rootId,step.taskId])}
      try {
        await once(ctx,'worker_start',args,op=>launch(ctx,args,op))
        started++
      } catch (error) {
        ctx.attempt.state.controller.signal.throwIfAborted()
        // Keep preceding receipts. Never replay an uncertain or failed launch.
        const reason='自动派发未能完成，请核对权限、任务和工作区。'
        db.run('UPDATE orchestration_coordination SET paused=? WHERE rootId=? AND runId=?',reason,ctx.rootId,schedule.runId)
        return reason+' '+notice
      }
    }
  }
  if (started) return '已按计划安排 '+started+' 项只读工作，等待回报。'
  if (task.managed && task.managed!=='summary') return notice
  const ready=open.filter(t=>t.next==='review' || t.status==='ready' && chain.policy.worker && !chain.policy.worker.reuseOnly)
  // A closed item is not a hand-back. One bounded reminder per version
  // asks the same authorized recipient to choose what may be shared.
  const report=check.localComplete && reportTarget(ctx)
  const outstanding=report && report.requireReport && !report.sent ?
    {itemId:report.itemId,status:'awaiting_report',version:report.version} : undefined
  const missing=outstanding ? [outstanding] : ready
  if (!missing.length) return notice
  const key=hash(outstanding ?? ready.map(t=>[t.taskId,t.status,t.dispatchId]))
  const inode=await identity(ctx.cwd)
  return db.transaction(()=>{
    const live=authority(ctx)
    const events=db.all<{eventKey:string}>("SELECT eventKey FROM orchestration_followups WHERE rootId=? AND kind='decision'",ctx.rootId)
    if (live.blocked || !live.policy.manager || events.length>=3 || events.some(e=>e.eventKey===key) ||
        db.get('SELECT 1 FROM worker_batches WHERE parentTaskId=?',task.id)) return notice
    reserveFollowUp(db,{rootId:ctx.rootId,sourceId:task.id,actorId:ctx.actorId,chatId:ctx.chatId,binding:ctx.binding,
      threadId:assertActive(ctx.ws,ctx.attempt,ctx.cwd),cwd:ctx.cwd,identity:inode,deadline:live.policy.manager.deadline},
      'decision',key,JSON.stringify(missing))
    return notice
  })
}
