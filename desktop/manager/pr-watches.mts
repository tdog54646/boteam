import { z } from 'zod'
import { storedJson } from '../../shared/guards.mts'
import { pullRequest } from '../bot-item-links.mts'
import { isReadOnlyItemRun } from '../bot-item-tool.mts'
import { collaboration } from '../collaboration.mts'
import { prSnapshot, type PullRequestState } from '../github-pr-state.mts'
import { assertActive, sourceActor, workerAccount } from '../workers/access.mts'
import { identity, sourceDirectory, verifyOrigin, verifyPath } from '../workers/directory.mts'
import { batchFor, type WorkerContext } from '../workers/store.mts'
import { authority, once, ref, request, tool, update, type Manager } from './context.mts'
import { reserveFollowUp } from './coordinator.mts'
import { workHistory } from './directory.mts'
import { connected, rememberPr, resolveDelivery } from './pr-identity.mts'
import { openItem } from './items.mts'
import { project } from './projects.mts'

const minute=60_000
const argumentsSchema=z.strictObject({pr:ref.optional(),itemId:ref,dispatchId:ref,minutes:z.number().int().min(1).max(120).optional(),...request})
type Watch={batchId:string;itemId:string;itemVersion:number;dispatchId:string;pr:string;revision:string;snapshot:string;
  expiresAt:number;nextCheck:number;failures:number;event:string|null}
type Event='merged'|'closed'|'conflict'|'review'|'comment'|'ci_passed'|'ci_failed'|'head_changed'|'timeout'|'unavailable'

function eventOf(initial:PullRequestState,now:PullRequestState):Event|undefined {
  if (now.head!==initial.head || now.branch!==initial.branch || now.headRepo!==initial.headRepo) return 'head_changed'
  if (now.state==='CLOSED') return 'closed'
  if (now.draft) return
  if (now.mergeable==='CONFLICTING') return 'conflict'
  if (now.checks==='FAILURE' || now.checks==='ERROR') return 'ci_failed'
  if (now.review==='CHANGES_REQUESTED' || now.unresolved || now.truncated) return 'review'
  if (now.state==='MERGED') return 'merged'
  if (now.discussion!==initial.discussion && !(initial.review!==now.review && now.review==='APPROVED')) return 'comment'
  if (now.checks==='SUCCESS' && now.mergeable==='MERGEABLE' && now.review!=='REVIEW_REQUIRED') return 'ci_passed'
  if (now.review!==initial.review) return 'comment'
  return undefined
}

function visible(ctx:Manager) {
  const {db}=ctx.ws
  return db.all<Watch & {state:string}>(`SELECT w.*,b.state FROM orchestration_pr_watches w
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
  if (!pr) throw new Error('请提供 owner/repo#编号 或 GitHub PR 链接。')
  return pr
}

async function arm(ctx:Manager,args:z.output<typeof argumentsSchema>) {
  const {ws,attempt,actorId,chatId,rootId}=ctx
  const {db}=ws
  const requested=explicitPr(args.pr)
  const revision=connected(ws,actorId)
  const {source,sourceIdentity}=await project(ctx,undefined,args.dispatchId)
  const validate=(pr?:string)=>{
    const live=authority(ctx)
    const item=openItem(ctx,args.itemId)
    if (pr && db.get(`SELECT 1 FROM orchestration_pr_watches w JOIN worker_batches b ON b.id=w.batchId
      WHERE b.rootId=? AND w.itemId=? AND w.pr=? AND w.event='head_changed'`,rootId,item.id,pr))
      throw new Error('检测到其他来源的新提交，请等待用户核实接管。')
    if (!live.policy.manager || live.ownerId!==actorId ||
        connected(ws,actorId)!==revision || item.status==='needs_you')
      throw new Error('当前请求不能安排 GitHub 跟进。')
    const work=workHistory(ctx,source,sourceIdentity,args.dispatchId)[0]
    if (!work?.canContinue || work.itemId!==item.id || work.status!=='succeeded' || !work.latest)
      throw new Error('请先关联同一事项下本聊天已交付、可续办的最新 Worker。')
    if (db.get('SELECT 1 FROM worker_batches WHERE parentTaskId=?',attempt.task.id) ||
        db.get("SELECT 1 FROM orchestration_messages WHERE sourceId=? AND type IN ('question','handoff')",attempt.task.id))
      throw new Error('先等待本轮工作结束，每次回报只登记一次 PR 等待。')
    if (db.get(`SELECT 1 FROM orchestration_pr_watches w JOIN worker_batches b ON b.id=w.batchId
        WHERE w.itemId=? AND w.event IS NULL AND b.state IN ('waiting','active')`,item.id))
      throw new Error('此事项已在等待 PR，请勿重复登记。')
    return {item,deadline:live.policy.manager.deadline}
  }
  const before=validate(requested).item.version
  const {pr,snapshot,local}=await resolveDelivery(ws,actorId,revision,attempt.state.controller.signal,args.dispatchId,requested)
  const inode=await identity(ctx.cwd)
  if (!sourceIdentity) throw new Error('无法核对原工作区。')
  await verifyPath(source,sourceIdentity)
  return {commit:()=>{
    const {item,deadline}=validate(pr)
    if (local) rememberPr(db,args.dispatchId,pr,local)
    if (item.version!==before) throw new Error('事项已变更，请核对后重新登记。')
    const now=Date.now()
    const expiresAt=Math.min(deadline-minute,now+(args.minutes ?? 120)*minute)
    if (expiresAt<=now) throw new Error('本次授权即将到期，请重新发起跟进。')
    const history=db.all<{snapshot:string;event:string}>(`SELECT w.snapshot,w.event FROM orchestration_pr_watches w
      JOIN worker_batches b ON b.id=w.batchId WHERE b.rootId=? AND w.itemId=? AND w.pr=? AND w.event IS NOT NULL`,
      rootId,item.id,pr)
    const repairs=history.filter(w=>['ci_failed','conflict','review'].includes(w.event))
    if (repairs.length>=3 || history.length>=6) throw new Error('已达到 PR 跟进上限，请报告现状并交由用户决定。')
    if (history.some(w=>w.event==='merged' || w.event==='closed' ||
        w.event==='ci_passed' && prSnapshot.parse(storedJson(w.snapshot)).head===snapshot.head))
      throw new Error('该 PR 或版本已结束等待，不能重复登记。')
    if (repairs.some(w=>prSnapshot.parse(storedJson(w.snapshot)).head===snapshot.head))
      throw new Error('请确认 Worker 已推送新的提交，避免重复等待失败的版本。')
    const watchId=reserveFollowUp(db,{rootId,sourceId:attempt.task.id,actorId,chatId,binding:ctx.binding,
      threadId:assertActive(ws,attempt,ctx.cwd),cwd:ctx.cwd,identity:inode,deadline},'pr',attempt.task.id,'')
    const input={botId:actorId,itemId:item.id,taskId:attempt.task.id}
    const linked=ws.botProfiles.items.link({...input,refs:[pr]})
    const updated=ws.botProfiles.items.update({...input,version:linked.version,status:'waiting',waitNote:'等待 GitHub '+pr+' 检查或评审，变化或到期时唤醒负责人。'})
    db.run(`INSERT INTO orchestration_pr_watches(batchId,itemId,itemVersion,dispatchId,pr,revision,snapshot,expiresAt,nextCheck,createdAt)
      VALUES(?,?,?,?,?,?,?,?,?,?)`,watchId,item.id,updated.version,args.dispatchId,pr,revision,JSON.stringify(snapshot),expiresAt,
      eventOf(snapshot,snapshot)?now:Math.min(expiresAt,now+minute),now)
    notify(ws,actorId)
    return {watchId,itemId:item.id,dispatchId:args.dispatchId,pr,status:'waiting',identity:local?'worker':'external',expiresAt,head:snapshot.head,next:'end_turn'}
  }}
}

export function prTools(ctx:Manager) {
  const {ws}=ctx
  return [
    tool(ctx,'bot_work_pr','用 Worker 的 GitHub 仓库、分支和提交查验 PR。省略 pr 时查找唯一匹配。不会创建 PR 或设置等待。',
      z.strictObject({dispatchId:ref,pr:ref.optional()}),async ({dispatchId,pr})=>{
        const revision=connected(ws,ctx.actorId)
        const {source,sourceIdentity}=await project(ctx,undefined,dispatchId)
        const check=()=>{
          authority(ctx)
          const work=workHistory(ctx,source,sourceIdentity,dispatchId)[0]
          if (connected(ws,ctx.actorId)!==revision || !work?.canContinue || work.status!=='succeeded')
            throw new Error('需要当前项目中可核验的最新 Worker 交付。')
        }
        check()
        const match=await resolveDelivery(ws,ctx.actorId,revision,ctx.attempt.state.controller.signal,dispatchId,explicitPr(pr))
        check()
        if (!match.local) throw new Error('目录工作没有可核验的 GitHub 仓库。')
        rememberPr(ws.db,dispatchId,match.pr,match.local)
        return {dispatchId,pr:match.pr,...match.local,state:match.snapshot.state,checks:match.snapshot.checks}
      }),
    tool(ctx,'automations_watch_pr','在 Worker 交付后登记一次 GitHub PR 等待。传当前事项 itemId、dispatchId，省略 pr 时按工作树查找。到期或 CI、冲突、评审状态变化会唤醒你。等待回执后结束回合。',
      argumentsSchema,args=>once(ctx,'watch_pr',args,async op=>{
        const wait=await arm(ctx,args)
        return ws.db.transaction(()=>op.save(wait.commit()))
      })),
    tool(ctx,'automations_watch_list','查看本聊天、本负责人已登记的 PR 等待及事件。',z.strictObject({}),()=>{
      authority(ctx)
      return {watches:visible(ctx).map(w=>({watchId:w.batchId,pr:w.pr,dispatchId:w.dispatchId,itemId:w.itemId,
        expiresAt:w.expiresAt,event:w.event ?? (w.state==='cancelled'?'cancelled':null)}))}
    }),
    tool(ctx,'automations_watch_cancel','取消指定的 PR 等待，不修改 GitHub。',z.strictObject({watchId:ref,...request}),
      args=>update(ctx,'watch_cancel',args,()=>{
        const watch=visible(ctx).find(w=>w.batchId===args.watchId)
        if (!watch || watch.event || !['waiting','active'].includes(watch.state)) throw new Error('没有可取消的 PR 等待。')
        openItem(ctx,watch.itemId)
        endWatch(ws,watch,'cancelled')
        return {watchId:watch.batchId,status:'cancelled'}
      })),
  ]
}

function endWatch(ws:WorkerContext,watch:Watch,event:Event|'cancelled'|'revoked',snapshot?:PullRequestState) {
  const {db}=ws
  const batch=batchFor(db,watch.batchId)
  if (!db.run(`UPDATE orchestration_pr_watches SET event=?,snapshot=coalesce(?,snapshot)
    WHERE batchId=? AND event IS NULL`,event,snapshot?JSON.stringify(snapshot):null,watch.batchId).changes) return
  if (!snapshot) db.run("UPDATE worker_batches SET state='cancelled' WHERE id=? AND state IN ('waiting','active')",watch.batchId)
  else {
    const count=db.required<{n:number}>(`SELECT count(*) AS n FROM orchestration_pr_watches w
      JOIN worker_batches b ON b.id=w.batchId WHERE b.rootId=? AND w.itemId=? AND w.pr=?
      AND w.event IN ('ci_failed','conflict','review')`,batch.rootId,watch.itemId,watch.pr).n
    db.run(`UPDATE orchestration_followups SET detail=? WHERE batchId=? AND kind='pr'`,JSON.stringify({
      watchId:watch.batchId,pr:watch.pr,itemId:watch.itemId,to:'dispatch:'+watch.dispatchId,event,
      repairsRemaining:Math.max(0,3-Math.max(1,count)),observed:event==='timeout' || event==='unavailable'?null:snapshot,
    }),watch.batchId)
  }
  if (event==='revoked') {
    db.afterCommit(()=>{if (!ws.closed) ws.event(batch.parentTaskId,'PR 等待已停止，原授权、事项或工作区无法核实。')})
    return
  }
  const item=ws.botProfiles.items.row(batch.actorId,watch.itemId)
  if (item.status==='waiting' && item.chatId===batch.chatId && item.version===watch.itemVersion) {
    ws.botProfiles.items.update({botId:batch.actorId,itemId:item.id,taskId:batch.parentTaskId,
      status:'working',version:item.version,note:'GitHub '+watch.pr+' · '+event})
    notify(ws,batch.actorId)
  }
}

// A registered wait is a single receipt. Never execute on behalf of a
// replacement account, a changed project, a closed item or a stopped root.
function verifyWatch(ws:WorkerContext,w:Watch) {
  const {db}=ws
  ws.lifetime.signal.throwIfAborted()
  const b=batchFor(db,w.batchId)
  const chain=collaboration(db,b.parentTaskId)
  if (b.state!=='active' || b.deadline<=Date.now() || !chain?.proactive || !chain.policy.manager ||
      chain.ownerId!==b.actorId || chain.rootId!==b.rootId || chain.policy.manager.deadline<Date.now() ||
      pullRequest(w.pr)?.ref!==w.pr || connected(ws,b.actorId)!==w.revision ||
      !db.get(`SELECT 1 FROM orchestration_pr_watches w JOIN bot_items i ON i.id=w.itemId
         JOIN bot_item_links l ON l.itemId=i.id AND l.kind='dispatch' AND l.ref=w.dispatchId
         JOIN bot_item_links p ON p.itemId=i.id AND p.kind='pr' AND p.ref=w.pr
         JOIN worker_jobs j ON j.id=w.dispatchId AND j.state='succeeded'
         JOIN worker_batches origin ON origin.id=j.batchId AND origin.binding=?
         JOIN collaboration_roots r ON r.id=j.rootId AND r.stopped=0
         WHERE w.batchId=? AND w.event IS NULL AND i.botId=? AND i.chatId=? AND i.status='waiting' AND i.version=w.itemVersion`,
        b.binding,b.id,b.actorId,b.chatId)) throw new Error('PR 等待已失效。')
  const owner=sourceActor(ws,b)
  if (chain.policy.readOnly || isReadOnlyItemRun(ws.composer.read(b.chatId,owner.actor)))
    throw new Error('当前会话已禁止更新事项。')
  return {b,owner}
}

async function checkWatch(ws:WorkerContext,w:Watch) {
  const {db}=ws
  const {b,owner}=verifyWatch(ws,w)
  const initial=prSnapshot.parse(storedJson(w.snapshot))
  const project=async()=>{
    await verifyOrigin(b.cwd,b.identity)
    const source=await sourceDirectory(db,ws.root,{chatId:b.chatId,bot:owner.actor},b.cwd,false)
    const expected=db.required<{source:string;sourceIdentity:string;accountId:string;binding:string}>(
      `SELECT s.source,s.sourceIdentity,s.accountId,s.binding
      FROM worker_session_jobs j JOIN worker_sessions s ON s.id=j.nativeSessionId
      WHERE j.id=? AND s.ownerId=? AND s.chatId=? AND NOT EXISTS (
        SELECT 1 FROM worker_session_jobs later WHERE later.nativeSessionId=j.nativeSessionId
          AND (SELECT rowid FROM worker_jobs WHERE id=later.id)>(SELECT rowid FROM worker_jobs WHERE id=j.id)
      )`,w.dispatchId,b.actorId,b.chatId)
    if (source!==expected.source) throw new Error('工作区已变更。')
    await verifyPath(source,expected.sourceIdentity)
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
    } catch {
      failed=true
      if (w.failures>=2) event='unavailable'
    }
    await project()
    if (Date.now()>=w.expiresAt) event='timeout'
    if (!event) {
      db.run('UPDATE orchestration_pr_watches SET failures=?,nextCheck=? WHERE batchId=? AND event IS NULL',
        failed?w.failures+1:0,Math.min(w.expiresAt,Date.now()+minute),b.id)
      return
    }
  }
  const reason=event
  db.transaction(()=>{
    verifyWatch(ws,w)
    endWatch(ws,w,reason,snapshot)
  })
}

export async function checkWatches(ws:WorkerContext) {
  const {db}=ws
  const due=db.all<Watch>(`SELECT w.* FROM orchestration_pr_watches w JOIN worker_batches b ON b.id=w.batchId
    WHERE b.state='active' AND w.event IS NULL AND w.nextCheck<=? ORDER BY w.nextCheck LIMIT 12`,Date.now())
  for (const w of due) {
    if (ws.closed) return
    try {await checkWatch(ws,w)} catch {
      if (ws.closed) return
      db.transaction(()=>endWatch(ws,w,'revoked'))
    }
  }
}
