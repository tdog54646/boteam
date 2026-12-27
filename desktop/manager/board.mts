import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { storedJson } from '../../shared/guards.mts'
import { maxSteps } from '../workers/plan.mts'
import { jobFor, terminalStates } from '../workers/store.mts'
import { authority, body, once, ref, request, tool, update, type Manager } from './context.mts'
import type { Gate, OrchestrationDispatch, Run, Task } from './store.mts'

const runArgs={runId:ref.optional()}
const taskFields={...runArgs,spec:body(),title:body(160).optional(),parentId:ref.optional(),
  deps:z.array(ref).max(maxSteps-1).optional()}
const taskSchema=z.strictObject({...taskFields,...request})
type NewTask = z.output<typeof taskSchema>

export function currentRun(ctx: Manager) {
  return ctx.ws.db.get<Run>(`SELECT * FROM orchestration_runs
    WHERE rootId=? AND actorId=? AND chatId=? AND binding=? AND current=1`,
    ctx.rootId,ctx.actorId,ctx.chatId,ctx.binding)
}
export function findRun(ctx: Manager, runId?: string) {
  const row=runId ? ctx.ws.db.get<Run>(`SELECT * FROM orchestration_runs
    WHERE id=? AND rootId=? AND actorId=? AND chatId=? AND binding=?`,
    runId,ctx.rootId,ctx.actorId,ctx.chatId,ctx.binding) : currentRun(ctx)
  if (!row) throw new Error('请指定当前会话中有权管理的 Run。')
  return row
}
export function findTask(ctx: Manager, taskId: string, runId?: string) {
  const row=ctx.ws.db.get<Task>('SELECT * FROM orchestration_tasks WHERE id=?',taskId)
  if (!row || runId && row.runId!==runId) throw new Error('任务不存在或不属于所选 Run。')
  findRun(ctx,row.runId)
  return row
}
function runView(row: Run) {
  return {runId:row.id,objective:row.objective,current:!!row.current,createdAt:row.createdAt}
}
function unbind(ctx: Manager) {
  ctx.ws.db.run('UPDATE orchestration_runs SET current=0 WHERE rootId=? AND actorId=? AND chatId=? AND binding=?',
    ctx.rootId,ctx.actorId,ctx.chatId,ctx.binding)
}
function createRun(ctx: Manager, objective: string) {
  const {db}=ctx.ws
  const count=db.required<{n:number}>('SELECT count(*) AS n FROM orchestration_runs WHERE rootId=?',ctx.rootId).n
  if (count>=maxSteps*2) throw new Error('本次请求已达到 Run 数量上限。')
  unbind(ctx)
  const id=randomUUID()
  db.run(`INSERT INTO orchestration_runs(id,rootId,chatId,actorId,binding,objective,createdAt) VALUES(?,?,?,?,?,?,?)`,
    id,ctx.rootId,ctx.chatId,ctx.actorId,ctx.binding,objective,Date.now())
  return findRun(ctx,id)
}

export function createTask(ctx: Manager, input: NewTask, quick=false) {
  const {db}=ctx.ws
  const {remaining}=authority(ctx,true)
  const run=quick && !input.runId && !currentRun(ctx) ? createRun(ctx,input.spec.slice(0,500)) : findRun(ctx,input.runId)
  const available=db.required<{n:number}>(`SELECT count(*) AS n FROM orchestration_tasks t
    JOIN orchestration_runs r ON r.id=t.runId WHERE r.rootId=? AND t.state IN ('pending','blocked')
    AND NOT EXISTS(SELECT 1 FROM orchestration_dispatches d WHERE d.taskId=t.id)`,ctx.rootId).n
  if (available>=remaining) throw new Error('待启动任务已达到本次协作的剩余额度。')
  const deps=input.deps ?? []
  if (new Set(deps).size!==deps.length) throw new Error('不能重复登记依赖。')
  // Edges always point at a pre-existing task of this run and are immutable.
  // This gives the graph a topological order without trusting a model plan.
  for (const id of deps) findTask(ctx,id,run.id)
  if (input.parentId) findTask(ctx,input.parentId,run.id)
  const id=randomUUID()
  db.run(`INSERT INTO orchestration_tasks(id,runId,title,spec,parentId,createdAt) VALUES(?,?,?,?,?,?)`,
    id,run.id,input.title || input.spec.slice(0,80),input.spec,input.parentId ?? null,Date.now())
  for (const dep of deps) db.run('INSERT INTO orchestration_dependencies(taskId,dependencyId) VALUES(?,?)',id,dep)
  return findTask(ctx,id)
}

export function latest(ctx: Manager, taskId: string) {
  return ctx.ws.db.get<OrchestrationDispatch>(
    'SELECT * FROM orchestration_dispatches WHERE taskId=? ORDER BY rowid DESC LIMIT 1',taskId)
}

function taskState(ctx: Manager, task: Task) {
  const dispatch=latest(ctx,task.id)
  if (!dispatch) return task.state
  const job=jobFor(ctx.ws.db,dispatch.id)
  if (dispatch.control==='abandoned' || dispatch.control==='stopped') return 'cancelled'
  if (dispatch.control==='stopping') return 'stopping'
  return terminalStates.has(job.state) ? job.state : 'dispatched'
}
export function taskView(ctx: Manager, task: Task) {
  const {db}=ctx.ws
  const deps=db.all<{dependencyId:string}>('SELECT dependencyId FROM orchestration_dependencies WHERE taskId=? ORDER BY rowid',task.id)
    .map(row=>findTask(ctx,row.dependencyId,task.runId))
  const gates=db.all<{id:string}>('SELECT id FROM orchestration_gates WHERE taskId=? AND decision IS NULL',task.id)
  const waiting=deps.filter(dep=>taskState(ctx,dep)!=='succeeded')
  const state=taskState(ctx,task)
  const ready=state==='pending' && !gates.length && !waiting.length
  const status=ready ? 'ready' : state==='pending' && waiting.some(dep=>['failed','blocked','cancelled'].includes(taskState(ctx,dep))) ?
    'blocked' : state==='succeeded' ? 'completed' : state
  const dispatch=latest(ctx,task.id)
  return {taskId:task.id,runId:task.runId,parentId:task.parentId,title:task.title,spec:task.spec,status,ready,
    deps:deps.map(d=>d.id),waitingFor:waiting.map(d=>d.id),pendingGates:gates.map(g=>g.id),
    dispatchId:dispatch?.id ?? null,result:(dispatch ?
      (state==='failed' || state==='succeeded' ? jobFor(db,dispatch.id).result : '') : task.result).slice(0,2000)}
}
function tasks(ctx: Manager, runId: string) {
  return ctx.ws.db.all<Task>('SELECT * FROM orchestration_tasks WHERE runId=? ORDER BY rowid',runId).map(task=>taskView(ctx,task))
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
  return [
    tool(ctx,'orchestration_run_create','登记一个目标并切换当前 Run，不会启动执行。',z.strictObject({objective:body(2000),...request}),
      args=>update(ctx,'run_create',args,()=>runView(createRun(ctx,args.objective)))),
    tool(ctx,'orchestration_run_current','查看当前 Run。',z.strictObject({}),()=>{
      const row=currentRun(ctx)
      return row ? runView(row) : {runId:null}
    }),
    tool(ctx,'orchestration_run_list','列出本次用户请求内你管理的全部 Run。',z.strictObject({}),()=>({
      runs:db.all<Run>(`SELECT * FROM orchestration_runs WHERE rootId=? AND actorId=? AND chatId=? AND binding=? ORDER BY rowid DESC`,
        ctx.rootId,ctx.actorId,ctx.chatId,ctx.binding).map(runView),
    })),
    tool(ctx,'orchestration_run_show','查看指定 Run 及任务，不切换绑定。',z.strictObject({runId:ref}),args=>({
      ...runView(findRun(ctx,args.runId)),tasks:tasks(ctx,args.runId),
    })),
    tool(ctx,'orchestration_run_use','切换当前 Run。已有任务的回报仍归原 Run。',z.strictObject({runId:ref,...request}),
      args=>update(ctx,'run_use',args,()=>{
        const run=findRun(ctx,args.runId)
        unbind(ctx)
        db.run('UPDATE orchestration_runs SET current=1 WHERE id=?',run.id)
        return runView(findRun(ctx,args.runId))
      })),
    tool(ctx,'orchestration_task_create','只登记任务。deps 和 parentId 必须是同一 Run 的已有任务。',taskSchema,
      args=>update(ctx,'task_create',args,()=>taskView(ctx,createTask(ctx,args)))),
    tool(ctx,'orchestration_task_list','查看任务与阻塞原因。ready=true 仅列出可启动任务。',z.strictObject({
      ...runArgs,ready:z.boolean().optional(),status:ref.optional(),
    }),args=>{
      const run=findRun(ctx,args.runId)
      return {runId:run.id,tasks:tasks(ctx,run.id).filter(t=>(!args.ready || t.ready) && (!args.status || t.status===args.status))}
    }),
    tool(ctx,'orchestration_task_update','更新尚未派出的任务。不能覆盖 Worker 回报或跳过依赖。',z.strictObject({
      taskId:ref,...runArgs,status:z.enum(['pending','blocked','ready','completed','failed','cancelled']),result:body(2000).optional(),...request,
    }),args=>update(ctx,'task_update',args,()=>{
      const task=findTask(ctx,args.taskId,args.runId)
      const view=taskView(ctx,task)
      if (view.dispatchId || ['completed','cancelled','failed'].includes(view.status))
        throw new Error('已派发或结算的任务不能直接改写。')
      if (['completed','ready'].includes(args.status) && (view.waitingFor.length || view.pendingGates.length))
        throw new Error('依赖或决策门尚未满足。')
      if (args.status==='completed' && !args.result) throw new Error('请记录可核验的任务结果。')
      const state=args.status==='completed' ? 'succeeded' : args.status==='ready' ? 'pending' : args.status
      db.run('UPDATE orchestration_tasks SET state=?,result=? WHERE id=?',state,args.result ?? '',task.id)
      return taskView(ctx,findTask(ctx,task.id))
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
      const runId=args.taskId ? findTask(ctx,args.taskId,args.runId).runId : findRun(ctx,args.runId).id
      return {runId,gates:db.all<Gate>(`SELECT g.* FROM orchestration_gates g JOIN orchestration_tasks t ON t.id=g.taskId
        WHERE t.runId=? AND (? IS NULL OR t.id=?) ORDER BY g.rowid`,runId,args.taskId ?? null,args.taskId ?? null)
        .filter(g=>!args.status || (g.decision===null)===(args.status==='pending')).map(gateView)}
    }),
    tool(ctx,'orchestration_gate_resolve','根据实际证据解除一个决策门。用户专属决定将向用户逐次请求确认。',z.strictObject({
      gateId:ref,decision:body(1000),evidence:body(2000),...request,
    }),args=>once(ctx,'gate_resolve',args,async op=>{
      authority(ctx)
      const gate=readGate(ctx,args.gateId)
      const options=z.array(z.string()).parse(storedJson(gate.options))
      if (gate.decision || options.length && !options.includes(args.decision)) throw new Error('决策已生效或选项无效。')
      if (gate.requiresUser && !await ctx.approve({title:'确认任务决策',detail:gate.question+'\n'+args.decision+'\n'+args.evidence}))
        throw new Error('用户未确认，决策门仍然关闭。')
      return db.transaction(()=>{
        authority(ctx)
        const live=readGate(ctx,gate.id)
        if (live.decision || live.question!==gate.question || live.options!==gate.options || live.requiresUser!==gate.requiresUser ||
            !db.run(`UPDATE orchestration_gates SET decision=?,evidence=?,resolvedBy=?,resolvedAt=? WHERE id=? AND decision IS NULL`,
              args.decision,args.evidence,gate.requiresUser?'user':ctx.actorId,Date.now(),gate.id).changes)
          throw new Error('决策门已更新，请重新查看。')
        return op.save(gateView(readGate(ctx,gate.id)))
      })
    })),
  ]
}
