import { randomUUID } from 'node:crypto'
import { withdrawn } from './transfer.mts'
import { z } from 'zod'
import { checkWorkPr, inspectWorkerPr } from './pr-discovery.mts'
import { storedJson } from '../../shared/guards.mts'
import { needsPurpose } from '../bot-item-commitments.mts'
import { pullRequest } from '../bot-item-links.mts'
import { isReadOnlyItemRun } from '../bot-item-tool.mts'
import { collaboration } from '../collaboration.mts'
import { prSnapshot, type PullRequestState } from '../github-pr-state.mts'
import { assertActive, sourceActor, verifyProjectFolder, workerAccount } from '../workers/access.mts'
import { identity, sourceDirectory, verifyOrigin, verifyPath } from '../workers/directory.mts'
import { batchFor, type WorkerContext } from '../workers/store.mts'
import { authority, once, ref, request, tool, update, type Manager } from './context.mts'
import { reserveFollowUp } from './coordinator.mts'
import { deliveryChecks, eventOf, snapshotPasses, type PrEvent as Event } from './delivery.mts'
import { workHistory } from './directory.mts'
import { connected, rememberPr, resolveDelivery } from './pr-identity.mts'
import { writeScope } from './executors.mts'
import { advanceWaitingVersion, attachWork, openItem, uniqueItem } from './items.mts'
import { focus } from './scope.mts'
import { project } from './projects.mts'

const minute=60_000
const prInput=z.string().trim().min(1).max(500)
const argumentsSchema=z.strictObject({pr:prInput.optional(),purpose:z.enum(['delivery','merge']).optional(),itemId:ref.optional(),dispatchId:ref.optional(),
  minutes:z.number().int().min(1).max(525600).optional(),by:z.iso.datetime({offset:true}).optional(),...request})
type Watch={watchId:string;batchId:string;itemId:string;itemVersion:number;dispatchId:string|null;pr:string;revision:string;snapshot:string;
  expiresAt:number;nextCheck:number;failures:number;event:string|null}


function visible(ctx:Manager) {
  const {db}=ctx.ws
  return db.all<Watch & {state:string;rootId:string;continuing:number}>(`SELECT w.*,b.state,b.rootId,
    EXISTS(SELECT 1 FROM orchestration_pr_milestones m WHERE m.watchId=w.watchId) AS continuing FROM orchestration_pr_watches w
    JOIN worker_batches b ON w.batchId=b.id JOIN bot_items i ON i.id=w.itemId AND i.botId=b.actorId AND i.chatId=b.chatId
    WHERE b.actorId=? AND b.binding=? AND b.chatId=? AND (? IS NULL OR w.itemId=?)
    ORDER BY w.rowid DESC LIMIT 100`,ctx.actorId,ctx.binding,ctx.chatId,ctx.itemScope ?? null,ctx.itemScope ?? null)
}

function notify(ws:WorkerContext,actor:string) {
  ws.db.afterCommit(()=>{if (!ws.closed) {ws.botProfiles.items.afterWrite?.(actor);ws.notify()}})
}

function explicitPr(value?:string) {
  if (value===undefined) return
  const pr=pullRequest(value)?.ref
  if (!pr || pr.indexOf('#')>201 || !Number.isSafeInteger(Number(pr.split('#')[1])))
    throw new Error('请提供 owner/repo#编号 或 GitHub PR 链接。')
  return pr
}

function pendingPrs(db:WorkerContext['db'],itemId:string,version:number) {
  return db.all<{pr:string}>(`SELECT w.pr FROM orchestration_pr_watches w JOIN worker_batches b ON b.id=w.batchId
    JOIN collaboration_roots r ON r.id=b.rootId AND r.stopped=0
    WHERE w.itemId=? AND w.itemVersion=? AND w.event IS NULL AND b.state<>'cancelled' ORDER BY w.rowid`,
    itemId,version).map(w=>w.pr)
}

function waitNote(prs:string[]) {
  const suffix='。事件或到期后跟进，原授权过期后通知主人。'
  const full='等待 GitHub '+prs.join('、')+suffix
  return full.length<=200 ? full : '正在等待 '+prs.length+' 个 GitHub PR，详情见关联记录'+suffix
}

async function arm(ctx:Manager,args:z.output<typeof argumentsSchema>) {
  const {ws,attempt,actorId,chatId,rootId}=ctx
  const {db}=ws
  const dispatchId=args.dispatchId ?? null
  const requested=explicitPr(args.pr)
  if (!requested && !dispatchId) throw new Error('请指定 PR 或已交付的 Worker。')
  if (args.minutes && args.by) throw new Error('请只指定一种等待期限。')
  const revision=connected(ws,actorId)
  const inode=await identity(ctx.cwd)
  const location=dispatchId ? await project(ctx,undefined,dispatchId) : undefined
  const {source,sourceIdentity}=location ?? {source:ctx.cwd,sourceIdentity:inode}
  const validate=(pr?:string)=>{
    const live=authority(ctx)
    if (!live.policy.manager || live.ownerId!==actorId || connected(ws,actorId)!==revision || !writeScope(ctx,live))
      throw new Error('当前请求不能安排 GitHub 跟进。')
    if (dispatchId && location) verifyProjectFolder(db,dispatchId,chatId,source,location.main.source)
    const work=dispatchId ? workHistory(ctx,source,sourceIdentity,dispatchId)[0] : undefined
    if (dispatchId && (!work?.canContinue || work.status!=='succeeded' || !work.latest))
      throw new Error('请先核对本聊天已交付、可续办的最新 Worker。')
    checkWorkPr(work?.workRef,pr)
    const selected=args.itemId ?? ctx.itemScope ?? work?.itemId
    const linked=!selected && pr ? db.all<{id:string}>(`SELECT i.id FROM bot_item_links l JOIN bot_items i ON i.id=l.itemId
      LEFT JOIN bot_item_pr_purposes p ON p.itemId=i.id AND p.ref=l.ref
      WHERE l.kind='pr' AND l.ref=? AND i.chatId=? AND i.botId=? AND i.status NOT IN ('done','canceled')
        AND p.purpose IS NOT 'reference' LIMIT 2`,
      pr,chatId,actorId) : []
    if (linked.length>1) throw new Error('找到多个关联事项，请明确指定 itemId。')
    const target=selected ?? linked[0]?.id ?? (pr ? uniqueItem(ctx,pr) : undefined)
    const item=target ? openItem(ctx,target) : undefined
    if (item && pr && !args.purpose && needsPurpose(db,item.id,pr))
      throw new Error('有明确验收要求，请用 purpose 指定 PR 停止点为 delivery 或 merge。')
    if (item && pr && !dispatchId && deliveryChecks(db,item.id).some(p=>p.pr===pr && p.bound))
      throw new Error('此 PR 已绑定 Worker，请使用对应派发编号。')
    if (item?.status==='needs_you' || work?.itemId && work.itemId!==item?.id)
      throw new Error('请核对事项、负责人和待决定的问题。')
    if (pr && db.get(`SELECT 1 FROM orchestration_pr_watches w JOIN worker_batches b ON b.id=w.batchId
      WHERE b.rootId=? AND w.pr=? AND w.event='head_changed'`,rootId,pr))
      throw new Error('检测到其他来源的新提交，请等待用户核实接管。')
    const current=db.get<{id:string;kind:string|null;state:string}>(`SELECT b.id,f.kind,b.state FROM worker_batches b
      LEFT JOIN orchestration_followups f ON f.batchId=b.id WHERE b.parentTaskId=?`,attempt.task.id)
    if (current && (current.kind!=='pr' || current.state!=='waiting') ||
        db.get("SELECT 1 FROM orchestration_messages WHERE sourceId=? AND type IN ('question','handoff')",attempt.task.id))
      throw new Error('请先等待本轮工作结束。')
    if (pr && db.get(`SELECT 1 FROM orchestration_pr_watches w JOIN worker_batches b ON b.id=w.batchId
      WHERE b.actorId=? AND b.chatId=? AND b.binding=? AND w.pr=? AND w.event IS NULL AND b.state<>'cancelled'`,
      actorId,chatId,ctx.binding,pr)) throw new Error('此 PR 已在等待，请勿重复登记。')
    if (db.required<{n:number}>(`SELECT count(*) AS n FROM orchestration_pr_watches w
        JOIN worker_batches b ON b.id=w.batchId WHERE b.rootId=?`,rootId).n>=16)
      throw new Error('已达到本次请求的 PR 跟进上限。')
    return {item,deadline:live.policy.manager.deadline,current}
  }
  const selected=validate(requested).item
  const signal=attempt.state.controller.signal
  const {pr,snapshot,local}=dispatchId ? await resolveDelivery(ws,actorId,revision,signal,dispatchId,requested) :
    {pr:requested!,snapshot:await ws.botServices.nativeConnectors.pullRequest(actorId,revision,requested!,signal),local:undefined}
  // The PR may only become known after looking up the Worker branch.
  // Pin a newly identified item before further async checks. Never
  // replace a version we already knew before the GitHub request.
  const before=selected ?? (requested ? undefined : validate(pr).item)
  if (!sourceIdentity) throw new Error('无法核对原工作区。')
  await verifyOrigin(ctx.cwd,inode)
  if (dispatchId) await verifyPath(source,sourceIdentity)
  return {commit:()=>{
    const live=validate(pr)
    if (live.item?.version!==before?.version || live.item?.id!==before?.id)
      throw new Error('事项已变更，请核对后重新登记。')
    const now=Date.now()
    const expiresAt=args.by ? Date.parse(args.by) : now+(args.minutes ?? 120)*minute
    if (!Number.isSafeInteger(expiresAt) || expiresAt<=now || expiresAt>now+525600*minute)
      throw new Error('请指定未来一年内的有效期限。')
    const history=db.all<{snapshot:string;event:string}>(`SELECT w.snapshot,w.event FROM orchestration_pr_watches w
      JOIN worker_batches b ON b.id=w.batchId WHERE b.rootId=? AND w.pr=? AND w.event IS NOT NULL`,rootId,pr)
    const repairs=history.filter(w=>['ci_failed','conflict','review'].includes(w.event))
    if (repairs.length>=3 || history.length>=6) throw new Error('已达到 PR 跟进上限，请报告现状并交由用户决定。')
    const merge=args.purpose==='merge' || live.item && db.get("SELECT 1 FROM bot_item_pr_purposes WHERE itemId=? AND ref=? AND purpose='merge'",live.item.id,pr)
    const green=history.filter(w=>w.event==='ci_passed').at(-1)
    if (green && !repairs.length && eventOf(prSnapshot.parse(storedJson(green.snapshot)),snapshot)==='head_changed')
      throw new Error('通过后 PR 来源或提交已改变，请先由用户确认。')
    if (history.some(w=>w.event==='merged' || w.event==='closed' ||
        !merge && w.event==='ci_passed' && snapshotPasses(snapshot) && eventOf(prSnapshot.parse(storedJson(w.snapshot)),snapshot)==='ci_passed'))
      throw new Error('该 PR 或版本已结束等待，不能重复登记。')
    if (repairs.some(w=>prSnapshot.parse(storedJson(w.snapshot)).head===snapshot.head))
      throw new Error('请确认 Worker 已推送新的提交，避免重复等待失败的版本。')
    const item=live.item ?? ws.botProfiles.items.create({botId:actorId,chatId,taskId:attempt.task.id,
      title:pr.length<=190?'跟进 PR '+pr:'跟进 GitHub PR #'+pr.split('#')[1],
      description:'核实目标提交、CI、冲突与评审，按原请求验收。',status:'working'})
    if (dispatchId) {
      if (local) rememberPr(db,dispatchId,pr,local)
      attachWork(ctx,dispatchId,item.id)
    }
    if (!live.item) focus(ctx,item.id)
    const watchId=randomUUID()
    const batchId=live.current?.id ?? reserveFollowUp(db,{rootId,sourceId:attempt.task.id,actorId,chatId,binding:ctx.binding,
      threadId:assertActive(ws,attempt,ctx.cwd),cwd:ctx.cwd,identity:inode,deadline:expiresAt+minute},'pr',attempt.task.id,'')
    db.run('UPDATE worker_batches SET deadline=max(deadline,?) WHERE id=?',expiresAt+minute,batchId)
    const input={botId:actorId,itemId:item.id,taskId:attempt.task.id}
    const version=ws.botProfiles.items.row(actorId,item.id).version
    const linked=ws.botProfiles.items.link({...input,refs:[pr],purpose:args.purpose ?? 'delivery'})
    const note=waitNote([...pendingPrs(db,item.id,version),pr])
    const updated=ws.botProfiles.items.update({...input,version:linked.version,status:'waiting',waitNote:note})
    advanceWaitingVersion(db,item.id,version,updated.version)
    db.run(`INSERT INTO orchestration_pr_watches(watchId,batchId,itemId,itemVersion,dispatchId,pr,revision,snapshot,expiresAt,nextCheck,createdAt)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`,watchId,batchId,item.id,updated.version,dispatchId,pr,revision,JSON.stringify(snapshot),expiresAt,
      eventOf(snapshot,snapshot)?now:Math.min(expiresAt,now+minute),now)
    notify(ws,actorId)
    return {watchId,itemId:item.id,dispatchId,pr,status:'waiting',identity:local?'worker':'external',expiresAt,head:snapshot.head,
      authorizationUntil:live.deadline,next:'end_turn'}
  }}
}

function existingMergeWait(ctx:Manager,args:z.output<typeof argumentsSchema>) {
  if (ctx.attempt.task.managed!=='summary' || args.minutes || args.by || args.purpose==='delivery') return
  const pr=explicitPr(args.pr)
  if (!pr && !args.dispatchId) return
  const matches=visible(ctx).filter(w=>w.rootId===ctx.rootId && !w.event && w.continuing && w.state==='returning' &&
    (!pr || w.pr===pr) && (!args.itemId || args.itemId===w.itemId) && (args.dispatchId ?? null)===w.dispatchId)
  const watch=matches.length===1 && matches[0]
  if (!watch) return
  const chain=authority(ctx)
  const current=openItem(ctx,watch.itemId)
  if (watch.revision!==connected(ctx.ws,ctx.actorId) || current.status!=='waiting' || current.version!==watch.itemVersion ||
      watch.expiresAt<=Date.now()) throw new Error('原等待已变更，请核对事项及授权。')
  return {watchId:watch.watchId,itemId:watch.itemId,dispatchId:watch.dispatchId,pr:watch.pr,status:'waiting',
    reused:true,expiresAt:watch.expiresAt,authorizationUntil:chain.policy.manager?.deadline,next:'await_merge'}
}

async function resumeWatch(ctx:Manager,args:{watchId:string;minutes?:number;by?:string}) {
  const {db}=ctx.ws
  const check=()=>{
    const chain=authority(ctx)
    const w=visible(ctx).find(w=>w.watchId===args.watchId)
    if (chain.kind!=='initial' || !ctx.itemScope || ctx.itemScope!==w?.itemId || w.rootId===ctx.rootId)
      throw new Error('需要主人在原事项中新发评论，按决定重新授权。')
    if (!w.event || !['timeout','expired','unavailable','revoked','ci_passed','merged','comment','review'].includes(w.event) ||
        db.get(`SELECT 1 FROM orchestration_pr_watches n WHERE n.itemId=? AND n.pr=? AND
          n.rowid>(SELECT rowid FROM orchestration_pr_watches WHERE watchId=?)`,w.itemId,w.pr,w.watchId) ||
        db.get('SELECT 1 FROM orchestration_pr_resumptions WHERE priorId=?',w.watchId))
      throw new Error('只能恢复最新的中断等待，不能重复恢复。')
    const current=openItem(ctx,w.itemId)
    // Further PRs of the same approved item share this one return. A
    // waiting status from another grant or even another turn is insufficient.
    const sibling=current.status==='waiting' && db.get(`SELECT 1 FROM orchestration_pr_resumptions r
      JOIN orchestration_pr_watches next ON next.watchId=r.watchId
      JOIN worker_batches b ON b.id=next.batchId
      WHERE b.parentTaskId=? AND b.rootId=? AND b.actorId=? AND b.binding=? AND b.state='waiting'
        AND next.itemId=? AND next.itemVersion=? AND next.event IS NULL`,
      ctx.attempt.task.id,ctx.rootId,ctx.actorId,ctx.binding,w.itemId,current.version)
    if (current.status!=='working' && !sibling || current.ask || current.questionsUnavailable)
      throw new Error('请先核实主人对本事项的决定。')
    return w
  }
  const prior=check()
  const wait=await arm(ctx,{itemId:prior.itemId,dispatchId:prior.dispatchId ?? undefined,pr:prior.pr,
    minutes:args.minutes,by:args.by})
  return {commit:()=>{
    check()
    const receipt=wait.commit()
    db.run('INSERT INTO orchestration_pr_resumptions(priorId,watchId) VALUES(?,?)',prior.watchId,receipt.watchId)
    return {...receipt,resumedFrom:prior.watchId}
  }}
}

export function prTools(ctx:Manager) {
  const {ws}=ctx
  return [
    tool(ctx,'bot_work_pr','用 Worker 的 GitHub 仓库、分支和提交查验 PR。省略 pr 时查找唯一匹配。不会创建 PR 或设置等待。',
      z.strictObject({dispatchId:ref,pr:prInput.optional()}),async ({dispatchId,pr})=>{
        const match=await inspectWorkerPr(ctx,dispatchId,explicitPr(pr))
        match.confirm()
        rememberPr(ws.db,dispatchId,match.pr,match.local)
        return {dispatchId,pr:match.pr,...match.local,state:match.snapshot.state,checks:match.snapshot.checks}
      }),
    tool(ctx,'automations_watch_pr','等待一个 GitHub PR。已有 PR 只需 pr，已派发工作传 dispatchId，沿用同一 itemId 可等待多个 PR。可选 minutes 或 ISO 时间 by，默认两小时，超过执行期限只通知主人。',
      argumentsSchema,args=>once(ctx,'watch_pr',args,async op=>{
        const existing=existingMergeWait(ctx,args)
        if (existing) return ws.db.transaction(()=>op.save(existing))
        const wait=await arm(ctx,args)
        return ws.db.transaction(()=>op.save(wait.commit()))
      })),
    tool(ctx,'automations_watch_resume','仅在主人对原事项明确要求继续时，用当前评论的新授权恢复中断或超时的观察。',z.strictObject({
      watchId:ref,minutes:argumentsSchema.shape.minutes,by:argumentsSchema.shape.by,...request,
    }),args=>once(ctx,'watch_resume',args,async op=>{
      const wait=await resumeWatch(ctx,args)
      return ws.db.transaction(()=>op.save(wait.commit()))
    })),
    tool(ctx,'automations_watch_list','查看本聊天、本负责人已登记的 PR 等待及事件。',z.strictObject({}),()=>{
      authority(ctx)
      return {watches:visible(ctx).map(w=>({watchId:w.watchId,pr:w.pr,dispatchId:w.dispatchId,itemId:w.itemId,
        expiresAt:w.expiresAt,next:w.event || w.state==='cancelled'?'inspect':w.continuing?'await_merge':'await_checks',
        event:w.event ?? (w.state==='cancelled'?'cancelled':null)}))}
    }),
    tool(ctx,'automations_watch_cancel','取消指定的 PR 等待，不修改 GitHub。',z.strictObject({watchId:ref,...request}),
      args=>update(ctx,'watch_cancel',args,()=>{
        const watch=visible(ctx).find(w=>w.watchId===args.watchId)
        if (!watch || watch.event || !['waiting','active'].includes(watch.state) &&
            !(watch.continuing && watch.state==='returning' && watch.rootId===ctx.rootId)) throw new Error('没有可取消的 PR 等待。')
        openItem(ctx,watch.itemId)
        endWatch(ws,watch,'cancelled')
        return {watchId:watch.watchId,status:'cancelled'}
      })),
  ]
}

function endWatch(ws:WorkerContext,receipt:Pick<Watch,'watchId'|'batchId'>,event:Event|'cancelled'|'revoked'|'expired',snapshot?:PullRequestState) {
  const {db}=ws
  // Ending one receipt may advance the other receipts on the same item.
  const watch=db.get<Watch>('SELECT * FROM orchestration_pr_watches WHERE watchId=? AND batchId=? AND event IS NULL',
    receipt.watchId,receipt.batchId)
  if (!watch) return
  const batch=batchFor(db,watch.batchId)
  if (!db.run(`UPDATE orchestration_pr_watches SET event=?,snapshot=coalesce(?,snapshot)
    WHERE watchId=? AND batchId=? AND event IS NULL`,event,snapshot?JSON.stringify(snapshot):null,watch.watchId,watch.batchId).changes) return
  // A long watch authorizes this bounded read only. Once the original
  // manager lease ends it cannot enqueue a model or spend any action.
  const deadline=db.get<{deadline:number}>(`SELECT json_extract(policy,'$.manager.deadline') AS deadline
    FROM collaboration_roots WHERE id=? AND stopped=0 AND json_valid(policy)`,batch.rootId)?.deadline
  const wake=!!snapshot && !!deadline && deadline>Date.now()
  const others=db.get('SELECT 1 FROM orchestration_pr_watches WHERE batchId=? AND event IS NULL',batch.id)
  if (wake) {
    const count=db.required<{n:number}>(`SELECT count(*) AS n FROM orchestration_pr_watches w
      JOIN worker_batches b ON b.id=w.batchId WHERE b.rootId=? AND w.pr=?
      AND w.event IN ('ci_failed','conflict','review')`,batch.rootId,watch.pr).n
    const detail={watchId:watch.watchId,pr:watch.pr,itemId:watch.itemId,
      ...(watch.dispatchId && {to:'dispatch:'+watch.dispatchId}),event,
      repairsRemaining:['merged','closed','head_changed'].includes(event)?0:Math.max(0,3-Math.max(1,count)),
      observed:event==='timeout' || event==='unavailable'?null:snapshot}
    db.run(`UPDATE orchestration_followups SET detail=json_insert(coalesce(nullif(detail,''),'[]'),'$[#]',json(?))
      WHERE batchId=? AND kind='pr'`,JSON.stringify(detail),watch.batchId)
  } else if (!others && !db.get("SELECT 1 FROM orchestration_followups WHERE batchId=? AND detail<>''",batch.id)) {
    db.run("UPDATE worker_batches SET state='cancelled' WHERE id=? AND state IN ('waiting','active')",watch.batchId)
  }
  if (event==='revoked') db.afterCommit(()=>{
    if (!ws.closed) ws.event(batch.parentTaskId,'PR 等待已停止，原授权、事项或工作区无法核实。')
  })
  const item=db.get<{version:number}>(`SELECT version FROM bot_items WHERE id=? AND chatId=? AND botId=? AND status='waiting'
    AND version=?`,watch.itemId,batch.chatId,batch.actorId,watch.itemVersion)
  if (!item) return
  const pending=pendingPrs(db,watch.itemId,item.version)
  const input={botId:batch.actorId,itemId:watch.itemId,taskId:batch.parentTaskId}
  const reason=event==='revoked'?'原授权、事项或工作区已改变':event==='expired' || event==='timeout'?'等待已到期':
    event==='unavailable'?'无法读取 GitHub 状态':'原请求执行期限已结束'
  const note='GitHub '+watch.pr+' · '+event
  if (pending.length) {
    const waiting=ws.botProfiles.items.update({...input,status:'waiting',version:item.version,waitNote:waitNote(pending)})
    const updated=wake ? waiting : ws.botProfiles.items.comment({...input,text:note+'。'+reason+'，请核实后继续。'})
    advanceWaitingVersion(db,watch.itemId,item.version,updated.version)
    notify(ws,batch.actorId)
    return
  }
  if (!wake && event!=='cancelled' || event==='unavailable' || event==='timeout')
    ws.botProfiles.items.update({...input,status:'needs_you',version:item.version,note,
      ask:note+'。'+reason+'，是否重新授权并继续核实？'})
  else {
    const updated=ws.botProfiles.items.update({...input,status:'working',version:item.version,note})
    if (wake) db.run('UPDATE orchestration_pr_watches SET itemVersion=? WHERE watchId=?',updated.version,watch.watchId)
  }
  notify(ws,batch.actorId)
}

// A summary may have moved the remaining observations to its own return
// lane, or queued a Worker whose summary will do so. If the last lane has
// failed, settle the unconsumed receipts in the same closing transaction.
export function releaseWatches(ws:WorkerContext,batchId?:string) {
  const {db}=ws
  const pending=db.all<Pick<Watch,'batchId'|'watchId'>>(`SELECT w.batchId,w.watchId
    FROM orchestration_pr_watches w JOIN worker_batches b ON b.id=w.batchId
    JOIN collaboration_roots r ON r.id=b.rootId AND r.stopped=0
    WHERE w.event IS NULL AND b.state IN ('closed','cancelled')
      AND (? IS NULL OR b.rootId=(SELECT rootId FROM worker_batches WHERE id=?))
      AND NOT EXISTS(SELECT 1 FROM worker_batches next WHERE next.rootId=b.rootId AND next.actorId=b.actorId
        AND next.chatId=b.chatId AND next.binding=b.binding AND next.state IN ('waiting','active','returning'))`,
    batchId ?? null,batchId ?? null)
  for (const receipt of pending) endWatch(ws,receipt,'revoked')
  if (!batchId) return
  // An event can be committed just before the queued model loses its
  // lease. Hand it back locally only if no newer user edit intervened.
  const failed=db.all<Watch & {actorId:string;parentTaskId:string}>(`SELECT w.*,b.actorId,b.parentTaskId
    FROM orchestration_pr_watches w JOIN worker_batches b ON b.id=w.batchId
    JOIN collaboration_roots r ON r.id=b.rootId AND r.stopped=0
    JOIN bot_items i ON i.id=w.itemId AND i.botId=b.actorId AND i.chatId=b.chatId
    LEFT JOIN tasks t ON t.id=b.resumeTaskId
    WHERE b.id=? AND (b.state='cancelled' OR t.status IN ('interrupted','failed'))
      AND w.event IS NOT NULL AND w.event NOT IN ('cancelled','revoked','expired')
      AND i.version=w.itemVersion AND i.status='working'`,batchId)
  for (const w of failed) {
    ws.botProfiles.items.update({botId:w.actorId,itemId:w.itemId,taskId:w.parentTaskId,status:'needs_you',
      version:w.itemVersion,ask:'GitHub '+w.pr+' · '+w.event+'。自动跟进未能完成，是否继续核实？'})
    notify(ws,w.actorId)
  }
}

export function expireWatches(ws:WorkerContext,batchId:string) {
  const pending=ws.db.all<Watch>('SELECT * FROM orchestration_pr_watches WHERE batchId=? AND event IS NULL',batchId)
  if (pending.length) ws.db.transaction(()=>{
    for (const watch of pending) endWatch(ws,watch,'expired')
  })
  return pending.length>0
}

// A registered wait is a single receipt. Never execute on behalf of a
// replacement account, a changed project, a closed item or a stopped root.
function verifyWatch(ws:WorkerContext,w:Watch) {
  const {db}=ws
  ws.lifetime.signal.throwIfAborted()
  const b=batchFor(db,w.batchId)
  const chain=collaboration(db,b.parentTaskId)
  if (withdrawn(db,b.parentTaskId,w.itemId) || b.state!=='active' || b.deadline<=Date.now() || !chain?.proactive || !chain.policy.manager ||
      chain.ownerId!==b.actorId || chain.rootId!==b.rootId ||
      pullRequest(w.pr)?.ref!==w.pr || connected(ws,b.actorId)!==w.revision ||
      !db.get(`SELECT 1 FROM orchestration_pr_watches w JOIN bot_items i ON i.id=w.itemId
         LEFT JOIN bot_item_links l ON l.itemId=i.id AND l.kind='dispatch' AND l.ref=w.dispatchId
         JOIN bot_item_links p ON p.itemId=i.id AND p.kind='pr' AND p.ref=w.pr
         LEFT JOIN worker_jobs j ON j.id=w.dispatchId AND j.state='succeeded'
         LEFT JOIN worker_batches origin ON origin.id=j.batchId AND origin.binding=?
         LEFT JOIN collaboration_roots r ON r.id=j.rootId AND r.stopped=0
         WHERE w.batchId=? AND w.watchId=? AND w.event IS NULL AND w.pr=? AND w.revision=?
           AND w.itemId=? AND w.dispatchId IS ? AND w.snapshot=?
           AND (w.dispatchId IS NULL OR l.ref IS NOT NULL AND origin.id IS NOT NULL AND r.id IS NOT NULL)
           AND i.botId=? AND i.chatId=? AND i.status='waiting' AND i.version=w.itemVersion`,
        b.binding,b.id,w.watchId,w.pr,w.revision,w.itemId,w.dispatchId,w.snapshot,b.actorId,b.chatId)) throw new Error('PR 等待已失效。')
  const owner=sourceActor(ws,b)
  if (chain.policy.readOnly || isReadOnlyItemRun(ws.composer.read(b.chatId,owner.actor)))
    throw new Error('当前会话已禁止更新事项。')
  return {b,owner}
}

// A green check is a milestone, not a new lease. Keep the original watch
// alive and let the existing return lane carry it across worker summaries.
function waitForMerge(ws:WorkerContext,w:Watch,snapshot:PullRequestState) {
  const {db}=ws
  if (!db.get("SELECT 1 FROM bot_item_pr_purposes WHERE itemId=? AND ref=? AND purpose='merge'",w.itemId,w.pr))
    return false
  const {b}=verifyWatch(ws,w)
  const now=Date.now()
  const first=db.run(`INSERT OR IGNORE INTO orchestration_pr_milestones(watchId,head,checkedAt) VALUES(?,?,?)`,
    w.watchId,snapshot.head,now).changes
  db.run(`UPDATE orchestration_pr_watches SET snapshot=?,nextCheck=?,failures=0 WHERE watchId=? AND event IS NULL`,
    JSON.stringify(snapshot),Math.min(w.expiresAt,now+minute),w.watchId)
  if (!first) return true
  const chain=collaboration(db,b.parentTaskId)
  if (chain?.policy.manager && chain.policy.manager.deadline>now) {
    const detail={watchId:w.watchId,pr:w.pr,itemId:w.itemId,event:'ci_passed',next:'await_merge',
      expiresAt:w.expiresAt,observed:snapshot,...(w.dispatchId && {to:'dispatch:'+w.dispatchId})}
    db.run(`UPDATE orchestration_followups SET detail=json_insert(coalesce(nullif(detail,''),'[]'),'$[#]',json(?))
      WHERE batchId=? AND kind='pr'`,JSON.stringify(detail),w.batchId)
  }
  const current=ws.botProfiles.items.row(b.actorId,w.itemId)
  const pending=pendingPrs(db,w.itemId,current.version)
  const updated=ws.botProfiles.items.update({botId:b.actorId,itemId:w.itemId,taskId:b.parentTaskId,
    status:'waiting',version:current.version,waitNote:pending.length===1 && w.pr.length<155 ?
      'GitHub '+w.pr+' 检查已通过，继续等待合并或其他变更。':waitNote(pending)})
  advanceWaitingVersion(db,w.itemId,current.version,updated.version)
  notify(ws,b.actorId)
  return true
}

async function checkWatch(ws:WorkerContext,w:Watch) {
  const {db}=ws
  const {b,owner}=verifyWatch(ws,w)
  const initial=prSnapshot.parse(storedJson(w.snapshot))
  const project=async()=>{
    await verifyOrigin(b.cwd,b.identity)
    if (!w.dispatchId) {verifyWatch(ws,w);return}
    const source=await sourceDirectory(db,ws.root,{chatId:b.chatId,bot:owner.actor},b.cwd,false)
    const expected=db.required<{source:string;sourceIdentity:string;accountId:string;binding:string}>(
      `SELECT s.source,s.sourceIdentity,s.accountId,s.binding
      FROM worker_session_jobs j JOIN worker_sessions s ON s.id=j.nativeSessionId
      WHERE j.id=? AND s.ownerId=? AND s.chatId=? AND NOT EXISTS (
        SELECT 1 FROM worker_session_jobs later WHERE later.nativeSessionId=j.nativeSessionId
          AND (SELECT rowid FROM worker_jobs WHERE id=later.id)>(SELECT rowid FROM worker_jobs WHERE id=j.id)
      )`,w.dispatchId,b.actorId,b.chatId)
    verifyProjectFolder(db,w.dispatchId,b.chatId,expected.source,source)
    await verifyPath(expected.source,expected.sourceIdentity)
    verifyProjectFolder(db,w.dispatchId,b.chatId,expected.source,source)
    workerAccount(ws,expected.accountId,expected.binding)
    verifyWatch(ws,w)
  }
  await project()
  let snapshot=initial
  let event:Event|undefined
  if (Date.now()>=w.expiresAt) event='timeout'
  else {
    let failed=false
    try {
      snapshot=await ws.botServices.nativeConnectors.pullRequest(b.actorId,w.revision,w.pr,ws.lifetime.signal)
      event=eventOf(initial,snapshot)
      if (event==='ci_passed' && db.get(`SELECT 1 FROM orchestration_pr_watches previous
        JOIN bot_item_pr_purposes p ON p.itemId=previous.itemId AND p.ref=previous.pr
        JOIN worker_batches b ON b.id=previous.batchId WHERE p.purpose='merge' AND p.itemId=? AND p.ref=?
          AND b.rootId=? AND previous.event='ci_passed' AND json_extract(previous.snapshot,'$.head')=?`,
        w.itemId,w.pr,b.rootId,snapshot.head)) event=undefined
    } catch {
      failed=true
      if (w.failures>=2) event='unavailable'
    }
    await project()
    if (Date.now()>=w.expiresAt) event='timeout'
    if (!event) {
      db.run('UPDATE orchestration_pr_watches SET failures=?,nextCheck=? WHERE watchId=? AND event IS NULL',
        failed?w.failures+1:0,Math.min(w.expiresAt,Date.now()+minute),w.watchId)
      return
    }
  }
  const reason=event
  db.transaction(()=>{
    verifyWatch(ws,w)
    if (reason==='ci_passed' && waitForMerge(ws,w,snapshot)) return
    endWatch(ws,w,reason,snapshot)
  })
}

export async function checkWatches(ws:WorkerContext) {
  const {db}=ws
  const due=db.all<Watch>(`SELECT w.* FROM orchestration_pr_watches w JOIN worker_batches b ON b.id=w.batchId
    WHERE b.state='active' AND w.event IS NULL AND w.nextCheck<=? ORDER BY w.nextCheck LIMIT 12`,Date.now())
  for (const row of due) {
    if (ws.closed) return
    const w=db.get<Watch>('SELECT * FROM orchestration_pr_watches WHERE watchId=? AND batchId=? AND event IS NULL',row.watchId,row.batchId)
    if (!w) continue
    try {await checkWatch(ws,w)} catch {
      if (ws.closed) return
      db.transaction(()=>endWatch(ws,w,'revoked'))
    }
  }
}

// A repair inherits only the remaining observation budget. The owner
// has already elected, approved and commissioned this exact correction.
// A general investigation or a bare PR in prose cannot trigger a read.
export async function followRepairs(ctx:Manager) {
  const {ws,attempt:{task}}=ctx
  if (ctx.role!=='coordinator' || task.managed!=='summary') return
  const {db}=ws
  const repairs=()=>db.all<{dispatchId:string;itemId:string;pr:string;expiresAt:number;revision:string;watchId:string}>(`
    SELECT r.dispatchId,w.itemId,w.pr,w.expiresAt,w.revision,w.watchId
    FROM orchestration_pr_repairs r JOIN orchestration_pr_watches w ON w.watchId=r.watchId
    JOIN worker_batches original ON original.id=w.batchId
    JOIN orchestration_worker_prs p ON p.dispatchId=w.dispatchId AND p.pr=w.pr
    JOIN orchestration_dispatches d ON d.id=r.dispatchId AND d.priorId=w.dispatchId AND d.writeApproved=1
    JOIN worker_jobs j ON j.id=d.id AND j.state='succeeded' AND j.artifact IS NOT NULL
    JOIN worker_batches b ON b.id=j.batchId AND b.rootId=original.rootId
    JOIN orchestration_report_heads h ON h.dispatchId=d.id AND h.repository=p.repository AND h.branch=p.branch AND h.head<>p.head
    JOIN bot_items i ON i.id=w.itemId AND i.botId=b.actorId AND i.chatId=b.chatId AND i.status IN ('working','waiting')
    WHERE b.resumeTaskId=? AND b.rootId=? AND b.binding=? AND b.chatId=? AND b.actorId=? AND w.expiresAt>?
      AND original.binding=b.binding AND original.actorId=b.actorId AND original.chatId=b.chatId
      AND NOT EXISTS(SELECT 1 FROM orchestration_pr_watches newer WHERE newer.pr=w.pr AND newer.itemId=w.itemId AND newer.rowid>w.rowid)
      AND NOT EXISTS(SELECT 1 FROM bot_item_events e WHERE e.itemId=i.id AND e.actor='user' AND e.createdAt>=w.createdAt)
      AND NOT EXISTS(SELECT 1 FROM orchestration_coordination c JOIN orchestration_tasks t ON t.runId=c.runId
        WHERE t.id=d.taskId AND c.rootId=b.rootId AND c.paused IS NOT NULL)`,task.id,ctx.rootId,ctx.binding,ctx.chatId,ctx.actorId,Date.now())
  for (const row of repairs()) {
    try {
      if (connected(ws,ctx.actorId)!==row.revision) continue
      const wait=await arm(ctx,{pr:row.pr,dispatchId:row.dispatchId,itemId:row.itemId,by:new Date(row.expiresAt).toISOString()})
      db.transaction(()=>{
        if (!repairs().some(r=>r.watchId===row.watchId) || connected(ws,ctx.actorId)!==row.revision) return
        const started=wait.commit()
        db.run('INSERT INTO orchestration_pr_resumptions(priorId,watchId) VALUES(?,?)',row.watchId,started.watchId)
      })
    } catch {
      ctx.attempt.state.controller.signal.throwIfAborted()
      // The original failure remains visible and still gates acceptance.
      // Never broaden the scope, re-dispatch work or extend the deadline.
    }
  }
}
