import { isItemClosed } from '../../shared/bot-item-status.mts'
import { dispatchItem } from '../bot-item-links.mts'
import { botPolicy } from '../collaboration.mts'
import { botItemTool } from '../bot-item-tool.mts'
import { deliveryScope, focus } from './scope.mts'
import { active, authority, type Manager } from './context.mts'
import { beforeClose } from './final-review.mts'
import { writeScope } from './executors.mts'

// Infer only from the present authenticated scope, never from the most
// recent chat item or a similar-looking title.
export function uniqueItem(ctx:Manager,pr?:string) {
  if (ctx.itemScope) return ctx.itemScope
  if (ctx.job || ctx.question || !writeScope(ctx,active(ctx))) return
  const candidates=[...deliveryScope(ctx).itemIds].filter(id=>
    !isItemClosed(ctx.ws.botProfiles.items.row(ctx.actorId,id).status) &&
    !(pr && ctx.ws.db.get("SELECT 1 FROM bot_item_pr_purposes WHERE itemId=? AND ref=? AND purpose='reference'",id,pr)))
  if (candidates.length>1) throw new Error('有多个交付事项，请用 itemId 选择本次工作归属。')
  return candidates[0]
}

export function runItem(ctx:Manager, runId:string) {
  return ctx.ws.db.get<{itemId:string}>('SELECT itemId FROM orchestration_run_items WHERE runId=?',runId)?.itemId
}

function scopedItem(ctx:Manager,ref:string,inspection=false) {
  const chain=authority(ctx)
  const readOnly=!writeScope(ctx,chain)
  if (ctx.job || ctx.question || readOnly && (!inspection || !ctx.itemScope)) throw new Error('本回合不能更改事项。')
  const item=ctx.ws.botProfiles.items.row(ctx.actorId,ref)
  if (item.chatId!==ctx.chatId || isItemClosed(item.status) || ctx.itemScope && ctx.itemScope!==item.id) throw new Error('只能关联本聊天中未关闭的事项。')
  return {item,readOnly}
}

export function openItem(ctx:Manager,ref:string) {
  return scopedItem(ctx,ref).item
}

// A verified owner comment authorizes a scoped investigation. The Run
// keeps that address internally even when the item itself is read-only.
export function bindRunItem(ctx:Manager,runId:string,ref:string) {
  const {item}=scopedItem(ctx,ref,true)
  ctx.ws.db.run('INSERT INTO orchestration_run_items(runId,itemId) VALUES(?,?)',runId,item.id)
}

// Only an authenticated host write may advance an observation from its
// exact prior version. A user edit leaves the old receipt invalid.
export function advanceWaitingVersion(db:Manager['ws']['db'],itemId:string,previous:number,next:number) {
  return db.run('UPDATE orchestration_pr_watches SET itemVersion=? WHERE itemId=? AND itemVersion=? AND event IS NULL',
    next,itemId,previous).changes>0
}

// Called inside the dispatch transaction. On rejection neither the worker
// nor the item event nor a partially successful receipt can escape.
export function attachWork(ctx:Manager, dispatchId:string, requested?:string) {
  const {db,botProfiles:{items}}=ctx.ws
  const existing=dispatchItem(db,dispatchId)
  const ref=requested ?? existing ?? uniqueItem(ctx)
  if (!ref) return
  const {item,readOnly}=scopedItem(ctx,ref,true)
  if (existing && existing!==item.id) throw new Error('不能将已有工作移到另一个事项。')
  if (db.get(`SELECT 1 FROM orchestration_pr_watches w JOIN worker_batches b ON b.id=w.batchId
    WHERE b.rootId=? AND w.itemId=? AND w.event='head_changed'`,ctx.rootId,item.id))
    throw new Error('检测到其他来源的新提交，请用户核实接管后再继续。')
  if (db.get(`SELECT 1 FROM orchestration_pr_watches w JOIN worker_batches b ON b.id=w.batchId
    WHERE b.rootId=? AND w.itemId=? AND w.event IN ('ci_failed','conflict','review')
    GROUP BY w.pr HAVING count(*)>=3`,ctx.rootId,item.id))
    throw new Error('已达到本次 PR 修复上限，请向用户报告剩余阻塞。')
  if (readOnly) {
    if (existing!==item.id || !db.get(`SELECT 1 FROM orchestration_dispatches d
        JOIN orchestration_tasks t ON t.id=d.taskId JOIN orchestration_run_items i ON i.runId=t.runId
        WHERE d.id=? AND d.writeApproved=0 AND i.itemId=?`,dispatchId,item.id))
      throw new Error('只读核验必须沿用本事项的授权范围。')
    return item.id
  }
  const input={botId:ctx.actorId,itemId:item.id,taskId:ctx.attempt.task.id}
  const linked=items.link({...input,refs:['dispatch:'+dispatchId]})
  const waiting=item.status==='waiting' && advanceWaitingVersion(db,item.id,item.version,linked.version)
  if (item.status==='planned' || item.status==='waiting' && !waiting || item.status==='needs_you' && !item.ask && !item.questionsUnavailable)
    items.update({...input,version:linked.version,status:'working'})
  db.afterCommit(()=>{items.afterWrite?.(ctx.actorId);ctx.ws.notify()})
  return item.id
}

// A new session or different wording does not refresh a spent repair.
// An independently commissioned read-only verification cannot repair a PR.
export function claimRepair(ctx:Manager,itemId:string,dispatchId:string,prior?:string) {
  const {db}=ctx.ws
  const failed=db.all<{watchId:string;dispatchId:string|null}>(`SELECT w.watchId,w.dispatchId
    FROM orchestration_pr_watches w JOIN worker_batches b ON b.id=w.batchId
    WHERE b.rootId=? AND w.itemId=? AND w.event IN ('ci_failed','conflict','review')
      AND w.rowid=(SELECT max(x.rowid) FROM orchestration_pr_watches x WHERE x.itemId=w.itemId AND x.pr=w.pr)`,
    ctx.rootId,itemId)
  if (!failed.length) return
  const target=failed.length===1 ? failed[0] : failed.find(w=>w.dispatchId===prior)
  if (!target || !db.run('INSERT OR IGNORE INTO orchestration_pr_repairs(watchId,dispatchId) VALUES(?,?)',
      target.watchId,dispatchId).changes) throw new Error('请核实对应失败的原 Worker、新提交与跟进状态，不能重复派发。')
}

// A verified owner returns in a read-only native session. Restore only
// chat-scoped item access, never service companions, owner memory or files.
export function returnItems(ctx:Manager, chain:ReturnType<typeof authority>) {
  const {task}=ctx.attempt
  const readOnly=task.managed!=='summary' || !writeScope(ctx,chain)
  return botItemTool(ctx.ws.botProfiles.items,{
    botId:ctx.actorId,chatId:ctx.chatId,taskId:task.id,replyId:task.replyId,readOnly,itemScope:ctx.itemScope,
    questions:botPolicy(ctx.ws.db,ctx.actorId)?.questions,
    beforeClose:id=>beforeClose(ctx,id),focusItem:id=>focus(ctx,id),
    verify:()=>{
      const live=authority(ctx)
      if (!readOnly && !writeScope(ctx,live)) throw new Error('事项写入权限已变更。')
    },
    notify:()=>ctx.ws.notify(),
  })
}
