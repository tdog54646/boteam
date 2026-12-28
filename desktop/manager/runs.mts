import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { storedJson } from '../../shared/guards.mts'
import { identity, sourceDirectory, verifyPath } from '../workers/directory.mts'
import { maxSteps } from '../workers/plan.mts'
import { active, authority, body, hash, once, ref, request, tool, type Manager } from './context.mts'
import type { Run } from './store.mts'
import { focus } from './scope.mts'
import { bindRunItem, runItem, uniqueItem } from './items.mts'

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

function unbind(ctx: Manager) {
  ctx.ws.db.run('UPDATE orchestration_runs SET current=0 WHERE rootId=? AND actorId=? AND chatId=? AND binding=?',
    ctx.rootId,ctx.actorId,ctx.chatId,ctx.binding)
}

function checkLimit(ctx: Manager) {
  const count=ctx.ws.db.required<{n:number}>('SELECT count(*) AS n FROM orchestration_runs WHERE rootId=?',ctx.rootId).n
  if (count>=maxSteps*2) throw new Error('本次请求已达到 Run 数量上限。')
}

function coordinator(ctx: Manager) {
  const chain=active(ctx)
  return (ctx.role==='coordinator' || ctx.role==='handoff') && chain.ownerId===ctx.actorId &&
    chain.proactive && !chain.policy.blocked
}

// Persist a non-reversible project key, never a raw working path. An old
// database without a key stays readable only from its original root.
export function scopeKey(ctx: Manager, source:string, inode:string) {
  return coordinator(ctx) ? hash([ctx.actorId,ctx.chatId,ctx.binding,source,inode]) : undefined
}
async function scope(ctx: Manager, create=false) {
  if (!coordinator(ctx)) return
  const source=await sourceDirectory(ctx.ws.db,ctx.ws.root,ctx.attempt.task,ctx.cwd,create)
  const inode=await identity(source).catch(()=>undefined)
  if (!inode && !create) return
  if (!inode) throw new Error('无法核实项目身份。')
  await verifyPath(source,inode)
  return scopeKey(ctx,source,inode)
}
function bind(ctx: Manager, runId:string, key:string) {
  ctx.ws.db.run('INSERT INTO orchestration_run_scopes(runId,rootId,projectKey) VALUES(?,?,?)',runId,ctx.rootId,key)
}

export function createRun(ctx: Manager, objective: string, key?: string, itemId=ctx.itemScope) {
  const {db}=ctx.ws
  checkLimit(ctx)
  unbind(ctx)
  const id=randomUUID()
  db.run(`INSERT INTO orchestration_runs(id,rootId,chatId,actorId,binding,objective,createdAt) VALUES(?,?,?,?,?,?,?)`,
    id,ctx.rootId,ctx.chatId,ctx.actorId,ctx.binding,objective,Date.now())
  if (key) bind(ctx,id,key)
  if (itemId) bindRunItem(ctx,id,itemId)
  return findRun(ctx,id)
}

interface Candidate extends Run {idle?:number}
export const plannedStep=z.strictObject({taskId:ref,mode:z.enum(['investigate','verify','review'])})
function runView(ctx: Manager, row: Candidate) {
  const bound=row.rootId===ctx.rootId
  const plan=bound && ctx.ws.db.get<{steps:string;paused:string|null}>(
    'SELECT steps,paused FROM orchestration_coordination WHERE runId=? AND rootId=?',row.id,ctx.rootId)
  return {runId:row.id,itemId:runItem(ctx,row.id),objective:row.objective,current:bound && !!row.current,createdAt:row.createdAt,
    ...(plan && {coordination:{steps:z.array(plannedStep).max(maxSteps).parse(storedJson(plan.steps)),paused:plan.paused}}),
    bound,resumable:!bound && !!row.idle && !ctx.attempt.task.managed}
}

function visible(ctx: Manager, key?: string, id?: string) {
  active(ctx)
  // A handoff changes the old root's coordinator, not ownership of the
  // sender's work. Only a verified comment on that exact open source can
  // reclaim the idle plan, with the same account, chat and project.
  const senderItem=ctx.role==='coordinator' && !ctx.attempt.task.managed ? ctx.itemScope : undefined
  return ctx.ws.db.all<Candidate>(`SELECT r.*,
    NOT EXISTS (SELECT 1 FROM worker_batches b WHERE b.rootId=r.rootId AND b.state IN ('waiting','active','returning'))
    AND NOT EXISTS (SELECT 1 FROM collaboration_turns c JOIN tasks t ON c.taskId=t.id
      WHERE c.rootId=r.rootId AND t.status NOT IN ('done','failed','interrupted')) AS idle
    FROM orchestration_runs r JOIN collaboration_roots o ON o.id=r.rootId AND o.stopped=0
    WHERE r.chatId=? AND r.actorId=? AND r.binding=? AND (? IS NULL OR r.id=?)
      AND (? IS NULL OR EXISTS(SELECT 1 FROM orchestration_run_items ri WHERE ri.runId=r.id AND ri.itemId=?))
      AND (r.rootId=? OR ((o.ownerId=r.actorId OR (idle AND EXISTS(
          SELECT 1 FROM orchestration_handoffs h JOIN orchestration_messages m ON m.id=h.messageId
          JOIN bot_items i ON i.id=h.sourceItem AND i.botId=r.actorId AND i.chatId=r.chatId
          WHERE i.id=? AND i.status NOT IN ('done','canceled') AND h.binding=r.binding
            AND m.rootId=r.rootId AND m.sender=r.actorId AND m.type='handoff')))
        AND (o.chatId=r.chatId OR EXISTS(
        SELECT 1 FROM collaboration_turns hand JOIN tasks t ON t.id=hand.taskId WHERE hand.kind='handoff'
          AND hand.rootId=o.id AND hand.actorId=r.actorId AND t.chatId=r.chatId AND t.verifiedKey<>''))
        AND EXISTS(SELECT 1 FROM orchestration_run_scopes s
          WHERE s.runId=r.id AND s.rootId=r.rootId AND s.projectKey=?)
        AND NOT EXISTS(SELECT 1 FROM orchestration_run_scopes s WHERE s.runId=r.id AND s.rootId=?)))
    ORDER BY (r.rootId=?) DESC,r.rowid DESC LIMIT 100`,
    ctx.chatId,ctx.actorId,ctx.binding,id ?? null,id ?? null,ctx.itemScope ?? null,ctx.itemScope ?? null,ctx.rootId,
    senderItem ?? null,key ?? null,ctx.rootId,ctx.rootId)
}

export function runTools(ctx:Manager, tasks:(ctx:Manager,runId:string)=>unknown[]) {
  const {db}=ctx.ws
  return [
    tool(ctx,'orchestration_run_create','登记一个目标并切换当前 Run，itemId 将后续派发关联到同一未关闭事项。',z.strictObject({objective:body(2000),itemId:ref.optional(),...request}),
      args=>once(ctx,'run_create',args,async op=>{
        authority(ctx)
        const key=await scope(ctx,true)
        return db.transaction(()=>{
          authority(ctx)
          const run=createRun(ctx,args.objective,key,args.itemId ?? uniqueItem(ctx))
          return op.save(runView(ctx,run))
        })
      })),
    tool(ctx,'orchestration_run_current','查看当前 Run。',z.strictObject({}),()=>{
      const row=currentRun(ctx)
      return row ? runView(ctx,row) : {runId:null}
    }),
    tool(ctx,'orchestration_run_list','列出本次及同一项目、会话和负责人名下的历史 Run。续办前先检查状态。',z.strictObject({}),async()=>({
      runs:visible(ctx,await scope(ctx)).map(r=>runView(ctx,r)),
    })),
    tool(ctx,'orchestration_run_show','查看指定 Run 和依赖，不切换绑定。',z.strictObject({runId:ref}),async args=>{
      const row=visible(ctx,await scope(ctx),args.runId)[0]
      if (!row) throw new Error('找不到当前范围内的 Run。')
      const view={...runView(ctx,row),tasks:tasks(ctx,row.id)}
      focus(ctx,'',row.id)
      return view
    }),
    tool(ctx,'orchestration_run_use','选择当前 Run 或续办已空闲的历史 Run。不会启动工作或复制旧权限。',z.strictObject({runId:ref,...request}),
      args=>once(ctx,'run_use',args,async op=>{
        authority(ctx)
        const key=await scope(ctx)
        return db.transaction(()=>{
          authority(ctx)
          const run=visible(ctx,key,args.runId)[0]
          if (!run) throw new Error('找不到当前范围内的 Run。')
          unbind(ctx)
          if (run.rootId!==ctx.rootId) {
            if (!key || !runView(ctx,run).resumable || !coordinator(ctx)) throw new Error('原计划仍在执行或无权续办。')
            checkLimit(ctx)
            bind(ctx,run.id,key)
          }
          db.run('UPDATE orchestration_runs SET current=1,rootId=? WHERE id=?',ctx.rootId,run.id)
          return op.save(runView(ctx,findRun(ctx,args.runId)))
        })
      })),
  ]
}
