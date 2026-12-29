import { platforms, platformType } from '../../shared/channel-catalog.mts'
import { z } from 'zod'
import { sameWork } from '../../shared/work-references.mts'
import { pullRequest } from '../bot-item-links.mts'
import { isReadOnlyItemRun } from '../bot-item-tool.mts'
import { answeredQuestion, botPolicy, nativeDispatchProviders, workReference } from '../collaboration.mts'
import { errorCode } from '../errors.mts'
import { activeItems, openPrs, projectKey, unfinishedPlans } from './activity.mts'
import { restoreScope } from './scope.mts'
import { itemDelivery } from './delivery.mts'
import { workspaceHead } from '../github-pr-state.mts'
import { accountBinding, workerAccount } from '../workers/access.mts'
import { workerModes } from '../workers/plan.mts'
import { identity, sourceDirectory, verifyPath } from '../workers/directory.mts'
import { terminalStates, type JobState } from '../workers/store.mts'
import { active, hash, ref, tool, type Manager } from './context.mts'
import { executors } from './executors.mts'
import { project, repoList } from './projects.mts'
import { orchestrationGuide } from './instructions.mts'

function linkedServices(ctx: Manager, id: string) {
  const {db}=ctx.ws
  const kinds=new Set(db.all<{provider:string}>(`SELECT DISTINCT provider FROM bot_native_grants
    WHERE botId=? AND state='connected' AND provider IN ('github','linear')
    UNION SELECT 'google' FROM bot_google_bindings b JOIN bot_google_accounts a ON b.email=a.email
      WHERE b.botId=? AND a.state='connected'
    UNION SELECT 'composio' FROM bot_composio_sessions s CROSS JOIN bot_composio_key WHERE s.botId=?`,id,id,id).map(row=>row.provider))
  for (const row of db.all<{id:string}>('SELECT id FROM channels WHERE botId=? AND enabled=1',id)) {
    const platform=platformType(row.id)
    if (platforms.some(p=>p.id===platform)) kinds.add(platform)
  }
  return [...kinds].sort()
}

function roster(ctx: Manager, details=false) {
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
    const actions:string[]=enabled ? offer.modes?.filter(mode=>mode==='question'||mode==='handoff' && !chain.policy.reviewers?.includes(b.id)) ?? [] : []
    const prior=enabled && answeredQuestion(db,chain,b.id)
    if (prior || chain.visited.has(b.id)) {
      actions.length=0
      if (prior && prior.targetBinding===accountBinding(db.account(b.accountId)) && offer?.modes?.includes('question'))
        actions.push('question')
    } else if (enabled && !chain.peer) actions.push('status')
    if (ctx.attempt.task.managed==='progress') actions.splice(0,actions.length,...actions.filter(a=>a==='status'))
    const address=chain.policy.group ? chatId : 'side:'+b.id
    bindings.set(b.id,hash([b.id,b.name,accountBinding(db.account(b.accountId)),address]))
    const specialty=details ? ctx.ws.botProfiles.specialty(b.id) : null
    return {id:b.id,name:b.name,agent:b.provider,provider:b.provider,specialty,linked:details ? linkedServices(ctx,b.id) : [],
      // Preserve the P4 field name without reviving a stale manually entered role.
      publicRole:specialty ?? '',self,paused,
      canTrackHandoff:actions.includes('handoff') && !chain.policy.readOnly &&
        (chain.policy.group || !!profile?.proactiveDelegation) && !isReadOnlyItemRun(ctx.attempt.task) &&
        !isReadOnlyItemRun(ctx.ws.composer.read(chain.policy.group?chatId:null,ctx.ws.chatBot(b.id))),
      followUpTo:prior && actions.length ? prior.id : undefined,
      busy:!!offer?.busy,projectMatch:!!offer?.projectMatch,actions,
      chats:actions.length ? [{chatId:address,to:'bot:'+b.id,route:chain.policy.group?'group':'isolated'}] : []}
  })
  return {bots,bindings,version:hash([bots,...bindings])}
}

export function botAddress(ctx: Manager, address: string, action?: string, chatId?: string) {
  const {bots,bindings}=roster(ctx)
  const key=address.replace(/^bot:/iu,'').trim()
  const exact=bots.find(b=>b.id===key)
  const folded=key.toLowerCase()
  const choices=exact ? [exact] : bots.filter(b=>b.name.toLowerCase()===folded)
  const bot=choices[0]
  if (!bot || choices.length!==1 || bot.self || bot.paused || !bot.actions.length ||
      action && !bot.actions.includes(action) || chatId && !bot.chats.some(c=>c.chatId===chatId))
    throw new Error('接收对象不可用、重名、已联系或不支持此操作。请重新查询 bot_list。')
  const seen=ctx.observed.get(bot.id)
  if (seen && seen!==bindings.get(bot.id)) throw new Error('Bot 身份已变更，请重新查询 bot_list。')
  ctx.observed.set(bot.id,bindings.get(bot.id)!)
  return bot
}

interface Work {
  accountId:string
  executorBinding:string
  itemId: string | null
  itemNumber: number | null
  itemStatus: string | null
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
  repository:string|null
  head:string|null
  verifiedPr:string|null
  agent: string
  artifactBound: number
  reusable: number
  latest: number
  started: number
  awaitingReview: number
  snoozedUntil: number|null
}

const address=z.object({
  dispatchId:z.uuid(),taskId:z.uuid(),runId:z.uuid(),workRef:workReference.nullable(),mode:z.enum(workerModes),
  agent:z.enum(nativeDispatchProviders),status:z.enum(['pending','running','waiting','resuming','asking','answering','succeeded']),
  itemId:z.uuid().nullable(),itemNumber:z.number().int().positive().nullable(),
})

// Read-only records of this coordinator in the same chat and project. Never
// return a provider's native history, private working path or login handles.
export function workHistory(ctx: Manager, source: string, sourceIdentity: string | null, dispatchId?: string, reference?:string) {
  return history(ctx,active(ctx),source,sourceIdentity,dispatchId,reference)
}

// At prompt assembly the provider has not yet authenticated its native
// session. Only supply host-generated addresses and state, never free text
// from another turn. All actions still re-read the live grant and history.
export async function currentWork(ctx:Manager, chain:ReturnType<typeof active>) {
  const {ws,attempt:{task}}=ctx
  if (!['coordinator','handoff','summary'].includes(ctx.role) || chain.blocked && chain.kind==='initial') return
  const project=await sourceDirectory(ws.db,ws.root,task,ctx.cwd,false).then(async source=>{
    // The per-chat private sandbox need not exist yet. Its address is
    // deterministic. Never create a project just to assemble context.
    const inode=await identity(source).catch(error=>{
      if (errorCode(error)!=='ENOENT') throw error
      return null
    })
    if (inode) await verifyPath(source,inode)
    return {source,inode}
  }).catch(()=>undefined)
  if (!project || ws.closed || !ctx.attempt.isActive()) return
  const {source,inode}=project
  ctx.itemProject=projectKey(ctx,source,inode)
  if (chain.kind!=='initial') {
    restoreScope(ctx,projectKey(ctx,source,null))
    return
  }
  if (ctx.role!=='coordinator') return
  const reference=ctx.itemScope || task.managed ? undefined : chain.policy.worker?.workRef ?? chain.policy.manager?.workRef
  const recent=inode && (chain.policy.worker && !chain.policy.worker.fresh || reference) ?
    history(ctx,chain,source,inode,undefined,undefined,true) : []
  const matches=reference ? recent.filter(row=>matchesWork(row,row.pullRequests,reference)) : []
  const lookup=reference ? {address:reference,items:new Set(matches.map(row=>row.itemId)),plans:new Set(matches.map(row=>row.runId))} : undefined
  const {items,more}=activeItems(ctx,source,inode,8,lookup)
  if (!ctx.itemScope && !task.managed) {
    const itemIds=items.filter(i=>reference || i.status!=='done' || i.needsReview || i.reportDue || i.goalComplete===false).map(i=>i.itemId)
    const plans=unfinishedPlans(ctx,ctx.itemProject,lookup)
    const truncated=plans.length>8 || more>0
    if (itemIds.length || plans.length || truncated)
      ctx.continuity={itemIds,runIds:plans.slice(0,8),locked:!!reference || !!chain.policy.worker?.reuseOnly,more:truncated}
  }
  const work=recent.filter(row=>row.canContinue).slice(0,4).map((row,i)=>({
    mostRecent:i===0,to:'dispatch:'+row.dispatchId,runId:row.runId,taskId:row.taskId,
    workRef:row.workRef,mode:row.mode,agent:row.agent,state:row.status,
    itemId:row.itemId,itemNumber:row.itemNumber,pullRequests:row.pullRequests,head:row.head,repository:row.repository}))
  const workers=recent.filter(row=>address.safeParse(row).success && (!terminalStates.has(row.status) || row.awaitingReview) &&
    !items.some(i=>i.itemId===row.itemId) && !work.some(w=>w.to==='dispatch:'+row.dispatchId))
    .slice(0,4).map(row=>({dispatchId:row.dispatchId,status:row.status,awaitingReview:!!row.awaitingReview}))
  return {priorDelivery:ctx.continuity,currentWork:work.length?work:undefined,activeItems:items.length?items:undefined,
    moreItems:more || undefined,activeWorkers:workers.length?workers:undefined}
}

function matchesWork(row:Work,prs:string[],reference:string) {
  return !!row.workRef && sameWork(row.workRef,reference) || !!row.itemNumber && reference==='item:'+row.itemNumber ||
    prs.some(pr=>sameWork('pr:'+pr,reference))
}

function history(ctx: Manager, chain:ReturnType<typeof active>, source: string, sourceIdentity: string | null, dispatchId?: string, reference?:string,summary=false) {
  // An MCP lookup may narrow an existing user address, never widen it.
  const ref=chain.policy.worker?.workRef ?? chain.policy.manager?.workRef ?? reference
  const unqualified=!!ref && !ref.includes('#') && !ref.startsWith('item:')
  const requested=unqualified ? null : dispatchId ?? null
  const available=new Map<string,boolean>()
  const links=new Map<string,{ref:string;supporting:boolean}[]>()
  function canContinue(row:Work,prs:string[]) {
    if (!row.reusable || row.artifactBound || !row.latest || row.itemStatus==='done' || row.itemStatus==='canceled' ||
        !chain.proactive || chain.blocked || !chain.policy.worker || chain.policy.worker.fresh || ref && !matchesWork(row,prs,ref) ||
        chain.policy.worker?.provider && row.agent!==chain.policy.worker.provider || !address.safeParse(row).success ||
        !ctx.ws.adapters[row.agent]?.managerTools) return false
    const key=JSON.stringify([row.accountId,row.executorBinding])
    if (!available.has(key)) {
      try {available.set(key,!!row.executorBinding && workerAccount(ctx.ws,row.accountId,row.executorBinding).provider===row.agent)}
      catch {available.set(key,false)}
    }
    return available.get(key)===true
  }
  const rows=ctx.ws.db.all<Work>(`SELECT j.id AS dispatchId,s.id AS sessionId,j.rootId,coalesce(t.runId,j.rootId) AS runId,
    s.accountId,s.binding AS executorBinding,
    i.id AS itemId,i.number AS itemNumber,i.status AS itemStatus,i.snoozedUntil,
    (j.state='succeeded' AND EXISTS(SELECT 1 FROM orchestration_criteria c WHERE c.taskId=t.id)
      AND NOT EXISTS(SELECT 1 FROM orchestration_reviews v WHERE v.dispatchId=d.id)) AS awaitingReview,
    coalesce(t.id,j.id) AS taskId,s.ownerId AS actorId,substr(json_extract(j.spec,'$.task'),1,500) AS task,
    coalesce(work.ref,json_extract(origin.policy,'$.worker.workRef')) AS workRef,json_extract(j.spec,'$.mode') AS mode,
    j.state AS status,d.control,b.state AS batchState,j.artifact AS version,
    coalesce(p.branch,CASE WHEN json_valid(s.directory) THEN json_extract(s.directory,'$.branch') END) AS branch,
    p.repository,p.head,p.pr AS verifiedPr,a.provider AS agent,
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
    LEFT JOIN orchestration_dispatches original ON original.id=first.id
    LEFT JOIN orchestration_task_work work ON work.taskId=original.taskId
    JOIN accounts a ON a.id=s.accountId JOIN worker_batches b ON b.id=j.batchId
    JOIN collaboration_roots r ON r.id=j.rootId
    LEFT JOIN orchestration_dispatches d ON d.id=j.id LEFT JOIN orchestration_tasks t ON t.id=d.taskId
    LEFT JOIN orchestration_worker_prs p ON p.dispatchId=j.id
    LEFT JOIN bot_item_links l ON l.kind='dispatch' AND l.ref=j.id
    LEFT JOIN orchestration_run_items ri ON ri.runId=t.runId
    LEFT JOIN bot_items i ON i.id=coalesce(l.itemId,ri.itemId) AND i.chatId=s.chatId AND i.botId=s.ownerId
    LEFT JOIN threads th ON th.chatId=s.chatId AND th.botId='worker:'||s.id AND th.accountId=s.accountId AND th.threadId=s.threadId
    WHERE s.ownerId=? AND s.chatId=? AND s.source=? AND s.sourceIdentity=? AND r.stopped=0 AND b.actorId=? AND b.binding=? AND j.depth=1
      AND json_valid(j.spec) AND json_valid(r.policy) AND (? IS NULL OR j.id=?) AND (? IS NULL OR i.id=?)
      AND (?=0 OR latest=1 OR j.state NOT IN ('succeeded','failed','blocked','cancelled'))
    ORDER BY (SELECT rowid FROM worker_jobs WHERE id=j.id) DESC`,
    sourceIdentity,ctx.actorId,ctx.chatId,source,sourceIdentity,ctx.actorId,ctx.binding,requested,requested,ctx.itemScope ?? null,ctx.itemScope ?? null,Number(summary))
    .map(row=>{
      if (row.itemId && !links.has(row.itemId)) links.set(row.itemId,ctx.ws.db.all<{ref:string;purpose:string|null}>(
        `SELECT l.ref,p.purpose FROM bot_item_links l LEFT JOIN bot_item_pr_purposes p ON p.itemId=l.itemId AND p.ref=l.ref
          WHERE l.itemId=? AND l.kind='pr' ORDER BY l.rowid DESC`,row.itemId)
        .flatMap(({ref,purpose})=>typeof ref==='string' && ref.length<=500 && pullRequest(ref)?.ref===ref ?
          [{ref,supporting:purpose==='reference'}] : []))
      const verified=workspaceHead.safeParse(row)
      const own=verified.success && typeof row.verifiedPr==='string' && pullRequest(row.verifiedPr)?.ref===row.verifiedPr &&
        row.verifiedPr.startsWith(verified.data.repository+'#') ? row.verifiedPr : undefined
      if (!own) {row.head=null;row.repository=null}
      const associated=row.itemId ? links.get(row.itemId) ?? [] : []
      // An item may span several repositories. Its sibling PRs are not
      // alternative addresses for a Worker commissioned for a specific PR.
      const target=row.workRef?.startsWith('pr:') ? row.workRef : undefined
      const pullRequests=own ? [own] : associated.filter(link=>!link.supporting &&
        (!target || sameWork('pr:'+link.ref,target))).map(link=>link.ref)
      const references=associated.filter(link=>link.supporting).map(link=>link.ref)
      return {...row,pullRequests,references,canContinue:canContinue(row,pullRequests)}
    })
  // Do not let a direct dispatch address bypass a collision in the same
  // project. An unqualified number is only useful if it identifies one repo.
  if (ref && unqualified) {
    const targets=new Set(rows.filter(row=>row.canContinue).flatMap(row=>
      [row.workRef,...row.pullRequests.map(pr=>'pr:'+pr)]
        .filter((key):key is string=>!!key && sameWork(key,ref)).map(key=>key.split(':')[1])))
    if (targets.size>1) for (const row of rows) row.canContinue=false
  }
  if (reference && reference!==ref)
    for (const row of rows) if (!matchesWork(row,row.pullRequests,reference)) row.canContinue=false
  return dispatchId ? rows.filter(row=>row.dispatchId===dispatchId) : rows
}
type WorkPrs={open:Set<string>;pending:Set<string>;needsReview:boolean}

function publicWork(row: ReturnType<typeof workHistory>[number],prs:WorkPrs) {
  const openPullRequests=row.pullRequests.filter(pr=>prs.open.has(pr))
  const pendingPullRequests=row.pullRequests.filter(pr=>prs.pending.has(pr))
  const active=!terminalStates.has(row.status) || !!row.latest && (row.snoozedUntil ?? 0)<=Date.now() &&
    row.itemStatus!=='canceled' && (prs.needsReview || !!openPullRequests.length ||
      row.itemStatus!=='done' && (!!row.awaitingReview || !!pendingPullRequests.length))
  return {active,openPullRequests,pendingPullRequests,awaitingReview:!!row.awaitingReview,dispatchId:row.dispatchId,taskId:row.taskId,runId:row.runId,workRef:row.workRef,task:row.task,
    itemId:row.itemId,itemNumber:row.itemNumber,itemStatus:row.itemStatus,pullRequests:row.pullRequests,references:row.references,
    mode:row.mode,agent:row.agent,worktree:'dispatch:'+row.dispatchId,branch:row.branch,repository:row.repository,head:row.head,status:row.status,
    control:row.control,version:row.version,canContinue:row.canContinue}
}

export function guideTool(ctx: Manager) {
  return tool(ctx,'skills_get','查看本机 MCP 编排指南或指定参考页。',z.strictObject({
    name:z.literal('orchestration').optional(),reference:ref.optional(),
  }),args=>({name:'orchestration',version:1,content:orchestrationGuide(args.reference)}))
}

export function discoveryTools(ctx: Manager) {
  return [
    tool(ctx,'agent_list','列出当前可选本机执行器和读写能力。指定 agent 切换服务会请求用户确认。',z.strictObject({}),()=>({
      agents:executors(ctx).map(e=>e.info),
    })),
    tool(ctx,'bot_list','刷新 Bot 的 SOUL.md 专长、已连接服务类型、当前项目匹配、可投递地址及可用动作。canTrackHandoff 表示支持带事项和回执的移交。按职责选择，使用稳定 ID。',z.strictObject({}),()=>{
      const {bots,bindings,version}=roster(ctx,true)
      ctx.observed=bindings
      return {bots,version}
    }),
    tool(ctx,'bot_chats','仅列出指定 Bot 当前可接收消息的授权地址。查历次正式答复请用 orchestration_inbox。',z.strictObject({bot:ref}),args=>{
      const bot=botAddress(ctx,args.bot)
      return {botId:bot.id,chats:bot.chats,actions:bot.actions}
    }),
    tool(ctx,'repo_list','查看授权项目来源。当前目录可直接使用，其余已登记目录使用时需用户确认。',z.strictObject({}),()=>repoList(ctx)),
    tool(ctx,'worktree_ps','列出当前工作区和本会话的受管工作。续办请给原 Dispatch 发送消息。',z.strictObject({repo:ref.optional()}),async args=>{
      const {source,repo,repoId,sourceIdentity}=await project(ctx,args.repo)
      const history=workHistory(ctx,source,sourceIdentity).filter(r=>r.latest)
      return {repoId,placements:repo ? ['current','new-child','new-top-level'] : ['current'],
        worktrees:[{selector:'current',current:true,busy:history.some(r=>!r.branch && !terminalStates.has(r.status))},
          ...history.map(row=>({selector:'dispatch:'+row.dispatchId,branch:row.branch,busy:!terminalStates.has(row.status),
            version:row.version,canContinue:row.canContinue}))]}
    }),
    tool(ctx,'bot_work_list','列出当前项目和聊天的工作与待跟进事项。active 包括待验收和 PR 未结的工作，下一页用 after 传 next。',z.strictObject({
      repo:ref.optional(),workRef:workReference.optional(),active:z.boolean().optional(),after:ref.optional(),
    }),async args=>{
      const {source,sourceIdentity}=await project(ctx,args.repo)
      const records=workHistory(ctx,source,sourceIdentity,undefined,args.workRef)
      const start=args.after ? records.findIndex(r=>r.dispatchId===args.after)+1 : 0
      if (args.after && !start) throw new Error('工作列表已变更，请重新读取。')
      const open=new Map<string,WorkPrs>()
      const work=[]
      for (const row of records.slice(start)) {
        if (args.workRef && !matchesWork(row,row.pullRequests,args.workRef)) continue
        const key=row.itemId ?? ''
        if (!open.has(key)) {
          const item=key ? itemDelivery(ctx.ws.db,key) : undefined
          open.set(key,{
            open:new Set(key ? openPrs(ctx,key) : []),
            pending:new Set(item?.pullRequests.filter(p=>!p.passed).map(p=>p.pr)),
            needsReview:item?.needsReview ?? false,
          })
        }
        const view=publicWork(row,open.get(key)!)
        if (!args.active || view.active) work.push(view)
        if (work.length>50) break
      }
      const summary=args.workRef ? {} : activeItems(ctx,source,sourceIdentity,50)
      return {...summary,work:work.slice(0,50),next:work.length>50 ? work[49]?.dispatchId : undefined}
    }),
  ]
}
