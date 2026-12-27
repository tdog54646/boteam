import { stat } from 'node:fs/promises'
import { z } from 'zod'
import { botPolicy } from '../collaboration.mts'
import { redact } from '../native.mts'
import { accountBinding } from '../workers/access.mts'
import { identity, repository, sourceDirectory } from '../workers/directory.mts'
import { terminalStates, type JobState } from '../workers/store.mts'
import { active, hash, ref, tool, type Manager } from './context.mts'
import { orchestrationGuide } from './instructions.mts'

function roster(ctx: Manager) {
  const {ws:{db},actorId,chatId}=ctx
  const chain=active(ctx)
  const offers=ctx.directory()?.members ?? []
  const all=db.all<{id:string;name:string;provider:string;accountId:string}>(`SELECT b.id,b.name,a.provider,b.accountId
    FROM bots b JOIN accounts a ON b.accountId=a.id WHERE b.archived=0
    AND (?=0 OR EXISTS(SELECT 1 FROM members m WHERE m.chatId=? AND m.botId=b.id)) ORDER BY b.rowid`,
    Number(chain.policy.group),chatId)
  const bindings=new Map<string,string>()
  const bots=all.filter(b=>!chain.policy.excluded.includes(b.id)).map(b=>{
    const profile=botPolicy(db,b.id)
    const self=b.id===actorId
    const offer=offers.find(m=>m.id===b.id)
    const paused=!!profile?.paused
    const enabled=!self && !paused && !!offer && !chain.blocked && chain.proactive && !!ctx.ws.adapters[b.provider]?.managerTools
    const actions:string[]=enabled ? offer.modes?.filter(mode=>mode==='question'||mode==='handoff') ?? [] : []
    if (enabled) actions.push('status')
    const address=chain.policy.group ? chatId : 'side:'+b.id
    bindings.set(b.id,hash([b.id,b.name,accountBinding(db.account(b.accountId)),address]))
    return {id:b.id,name:b.name,provider:b.provider,publicRole:redact(profile?.publicRole || ''),self,paused,
      busy:!!offer?.busy,projectMatch:!!offer?.projectMatch,actions,
      chats:actions.length ? [{chatId:address,to:'bot:'+b.id,route:chain.policy.group?'group':'isolated'}] : []}
  })
  return {bots,bindings,version:hash([bots,...bindings])}
}

export function botAddress(ctx: Manager, address: string, action?: string, chatId?: string) {
  const {bots,bindings}=roster(ctx)
  const key=address.replace(/^bot:/u,'')
  const exact=bots.find(b=>b.id===key)
  const choices=exact ? [exact] : bots.filter(b=>b.name===key)
  const bot=choices[0]
  if (!bot || choices.length!==1 || bot.self || bot.paused || !bot.actions.length ||
      action && !bot.actions.includes(action) || chatId && !bot.chats.some(c=>c.chatId===chatId))
    throw new Error('接收对象不可用、重名、已联系或不支持此操作。请重新查询 bot_list。')
  const seen=ctx.observed.get(bot.id)
  if (seen && seen!==bindings.get(bot.id)) throw new Error('Bot 身份已变更，请重新查询 bot_list。')
  ctx.observed.set(bot.id,bindings.get(bot.id)!)
  return bot
}

export async function project(ctx: Manager) {
  const {ws,attempt:{task,state},cwd}=ctx
  const source=await sourceDirectory(ws.db,ws.root,task,cwd,false)
  const exists=await stat(source).then(s=>s.isDirectory(),()=>false)
  const repo=exists ? await repository(source,state.controller.signal) : null
  const key=hash([ctx.chatId,ctx.actorId,source])
  active(ctx)
  return {source,repo,repoId:'id:'+key,sourceIdentity:exists ? await identity(source) : null}
}

interface Work {
  dispatchId: string
  sessionId: string
  rootId: string
  runId: string
  taskId: string
  actorId: string
  task: string
  workRef: string | null
  mode: string
  status: JobState
  control: string | null
  batchState: string
  version: string | null
  branch: string | null
  agent: string
  artifactBound: number
  reusable: number
  latest: number
  started: number
}

// Read-only records of this coordinator in the same chat and project. Never
// return a provider's native history, private working path or login handles.
export function workHistory(ctx: Manager, source: string, sourceIdentity: string | null, dispatchId?: string) {
  const chain=active(ctx)
  const ref=chain.policy.worker?.workRef ?? null
  return ctx.ws.db.all<Work>(`SELECT j.id AS dispatchId,s.id AS sessionId,j.rootId,coalesce(t.runId,j.rootId) AS runId,
    coalesce(t.id,j.id) AS taskId,s.ownerId AS actorId,substr(json_extract(j.spec,'$.task'),1,500) AS task,
    json_extract(origin.policy,'$.worker.workRef') AS workRef,json_extract(j.spec,'$.mode') AS mode,
    j.state AS status,d.control,b.state AS batchState,j.artifact AS version,
    CASE WHEN json_valid(s.directory) THEN json_extract(s.directory,'$.branch') END AS branch,a.provider AS agent,
    (json_extract(first.spec,'$.reviewOf') IS NOT NULL OR json_extract(first.spec,'$.artifactFrom') IS NOT NULL) AS artifactBound,
    (th.threadId IS NOT NULL AND r.stopped=0 AND s.directory IS NOT NULL AND s.sourceIdentity=?
      AND j.reviewerId IS NULL AND json_extract(j.spec,'$.mode')<>'review' AND (d.control IS NULL OR d.control='released')
      AND j.state NOT IN ('cancelled','blocked','failed') AND b.state<>'cancelled') AS reusable,
    NOT EXISTS(SELECT 1 FROM worker_session_jobs k WHERE k.nativeSessionId=s.id AND k.id<>j.id
      AND (SELECT rowid FROM worker_jobs WHERE id=k.id)>(SELECT rowid FROM worker_jobs WHERE id=j.id)) AS latest,
    EXISTS(SELECT 1 FROM worker_dispatches wd JOIN tasks n ON n.id=wd.taskId
      WHERE wd.jobId=j.id AND n.startedAt IS NOT NULL) AS started
    FROM worker_session_jobs j JOIN worker_sessions s ON s.id=j.nativeSessionId
    -- Aliases reserve later attempts. The original job owns the thread's work reference and artifact binding.
    JOIN worker_jobs first ON first.rowid=(SELECT min(rowid) FROM worker_jobs WHERE sessionId=s.id)
    JOIN collaboration_roots origin ON origin.id=first.rootId AND json_valid(origin.policy) AND json_valid(first.spec)
    JOIN accounts a ON a.id=s.accountId JOIN worker_batches b ON b.id=j.batchId
    JOIN collaboration_roots r ON r.id=j.rootId
    LEFT JOIN orchestration_dispatches d ON d.id=j.id LEFT JOIN orchestration_tasks t ON t.id=d.taskId
    LEFT JOIN threads th ON th.chatId=s.chatId AND th.botId='worker:'||s.id AND th.accountId=s.accountId AND th.threadId=s.threadId
    WHERE s.ownerId=? AND s.chatId=? AND s.source=? AND b.actorId=? AND b.binding=? AND j.depth=1
      AND json_valid(j.spec) AND json_valid(r.policy) AND (? IS NULL OR j.id=?)
    ORDER BY (SELECT rowid FROM worker_jobs WHERE id=j.id) DESC LIMIT 50`,
    sourceIdentity,ctx.actorId,ctx.chatId,source,ctx.actorId,ctx.binding,dispatchId ?? null,dispatchId ?? null)
    .map(row=>({...row,canContinue:!!(row.reusable && !row.artifactBound && row.latest && !chain.policy.worker?.fresh && (!ref || ref===row.workRef) &&
      ctx.ws.adapters[row.agent]?.managerTools && chain.proactive && !chain.blocked)}))
}
function publicWork(row: ReturnType<typeof workHistory>[number]) {
  return {dispatchId:row.dispatchId,taskId:row.taskId,runId:row.runId,workRef:row.workRef,task:row.task,
    mode:row.mode,agent:row.agent,worktree:'dispatch:'+row.dispatchId,branch:row.branch,status:row.status,
    control:row.control,version:row.version,canContinue:row.canContinue}
}

export function guideTool(ctx: Manager) {
  return tool(ctx,'skills_get','查看本机 MCP 编排指南或指定参考页。',z.strictObject({
    name:z.literal('orchestration').optional(),reference:ref.optional(),
  }),args=>({name:'orchestration',version:1,content:orchestrationGuide(args.reference)}))
}

export function discoveryTools(ctx: Manager) {
  return [
    tool(ctx,'bot_list','刷新本轮可见 Bot、公开职责、可投递地址及可用动作。使用稳定 ID。',z.strictObject({}),()=>{
      const {bots,bindings,version}=roster(ctx)
      ctx.observed=bindings
      return {bots,version}
    }),
    tool(ctx,'bot_chats','查看指定 Bot 可接收消息的授权地址。',z.strictObject({bot:ref}),args=>{
      const bot=botAddress(ctx,args.bot)
      return {botId:bot.id,chats:bot.chats,actions:bot.actions}
    }),
    tool(ctx,'repo_list','列出当前会话已授权的项目。仅能在本机当前项目工作。',z.strictObject({}),async()=>{
      const {repo,repoId}=await project(ctx)
      return {repos:[{repoId,current:true,authorized:true,kind:repo?'git':'folder'}]}
    }),
    tool(ctx,'worktree_ps','列出当前工作区和本会话的受管工作。续办请给原 Dispatch 发送消息。',z.strictObject({}),async()=>{
      const {source,repo,repoId,sourceIdentity}=await project(ctx)
      const history=workHistory(ctx,source,sourceIdentity).filter(r=>r.latest)
      return {repoId,placements:repo ? ['current','new-child','new-top-level'] : ['current'],
        worktrees:[{selector:'current',current:true,busy:history.some(r=>!r.branch && !terminalStates.has(r.status))},
          ...history.map(row=>({selector:'dispatch:'+row.dispatchId,branch:row.branch,busy:!terminalStates.has(row.status),
            version:row.version,canContinue:row.canContinue}))]}
    }),
    tool(ctx,'bot_work_list','查询本会话在当前项目的在途和历史工作，确认是否沿用原 Dispatch。',z.strictObject({
      workRef:ref.optional(),active:z.boolean().optional(),
    }),async args=>{
      const {source,sourceIdentity}=await project(ctx)
      return {work:workHistory(ctx,source,sourceIdentity).filter(row=>(!args.workRef || args.workRef===row.workRef) &&
        (!args.active || !terminalStates.has(row.status))).map(publicWork)}
    }),
  ]
}
