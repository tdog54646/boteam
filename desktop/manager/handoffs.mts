import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { ItemCommitment } from '../../shared/contracts/bot-items.mts'
import { readCommitments } from '../bot-item-commitments.mts'
import { isReadOnlyItemRun } from '../bot-item-tool.mts'
import { turnSettings } from '../turn-data.mts'
import { collaboration, handoffNotice, maxHandoffs } from '../collaboration.mts'
import { active, body, once, ref, request, tool, type Manager } from './context.mts'
import { itemDelivery } from './delivery.mts'
import { writeScope } from './executors.mts'
import { finalReview } from './final-review.mts'
import { deliveryScope, focus, goalFor } from './scope.mts'
import { boundTransfer, reportSeal } from './transfer.mts'
import { signOff } from './sign-off.mts'

// This runs in the same transaction as both the invitation and the receipt.
// A recipient gets a local item with only the explicitly shared fields.
export function bindHandoff(ctx:Manager,messageId:string,childId:string,
  input:{itemId?:string;subject?:string;acceptance?:string;requireReport?:boolean;commitments?:ItemCommitment[]}) {
  const {ws:{db,botProfiles:{items}},actorId,chatId,binding,attempt:{task}}=ctx
  const chain=active(ctx)
  const {itemIds,runs}=deliveryScope(ctx)
  const candidates=[...itemIds].map(id=>items.row(actorId,id)).filter(i=>!['done','canceled'].includes(i.status))
  if (!input.itemId && candidates.length>1) throw new Error('有多份交付，请用 itemId 明确本次移交的事项。')
  let source=input.itemId ? items.row(actorId,input.itemId) : candidates[0]
  if (!source && ctx.continuity && !ctx.continuity.separate &&
      !runs.some(r=>ctx.continuity?.runIds.includes(r.id)))
    throw new Error('仍有原交付，请传入原事项 itemId，或用 orchestration_request_scope 选定原计划或说明是独立话题。')
  const standalone=runs.filter(r=>db.get(`SELECT 1 FROM orchestration_tasks t WHERE t.runId=?
    AND NOT EXISTS(SELECT 1 FROM orchestration_run_items WHERE runId=t.runId)`,r.id))
  if (!source && standalone.some(r=>!db.get('SELECT 1 FROM orchestration_runs WHERE id=? AND rootId=?',r.id,ctx.rootId)))
    throw new Error('核对历史计划不会转移归属。请先用 orchestration_run_use 续办，再移交。')
  // Ownership always creates a durable, versioned return path. One-off
  // requests for advice use question and never pass through this branch.
  if (!writeScope(ctx,chain) || chain.policy.reviewers?.includes(actorId)) throw new Error('只读回合不能移交事项。')
  const child=db.required<{runSettings:string}>('SELECT runSettings FROM tasks WHERE id=?',childId)
  if (!collaboration(db,childId)?.proactive || isReadOnlyItemRun(turnSettings(child.runSettings)))
    throw new Error('此接管人没有主动委派或事项验收权限。请保留原交付，查询 bot_list 选择可接管的成员。')
  const title=input.subject?.slice(0,200) || '接管交付'
  const doneMeans=input.acceptance ?? ''
  if (source) focus(ctx,source.id)
  if (source && itemDelivery(db,source.id).blockers.includes('missing_contract'))
    throw new Error('请在移交前为原事项登记验收条件和证据来源。')
  if (!source) {
    // The original owner reviews the authenticated receipt. The recipient
    // must independently satisfy the supplied acceptance terms.
    // Preserve the shared brief in the detail. Repeating its PR addresses
    // as *local* criteria would force the sender to watch the same PRs
    // with a second GitHub account. Never rewrite a pre-existing item.
    const review='逐项核对接管条件和交付回执'
    source=items.row(actorId,items.create({botId:actorId,chatId,taskId:task.id,title,status:'working',
      ...(doneMeans && {description:doneMeans,doneMeans:review,commitments:[{criterion:review,source:'manager',reviewer:'manager'}]})}).id)
    focus(ctx,source.id)
    for (const {id} of standalone)
      db.run('INSERT INTO orchestration_run_items(runId,itemId) VALUES(?,?)',id,source.id)
  }
  if (source.chatId!==chatId || ctx.itemScope && source.id!==ctx.itemScope || ['done','canceled'].includes(source.status))
    throw new Error('只能移交当前聊天授权中的未完成事项。')
  const origin=db.get<{goalId:string}>(`SELECT goalId FROM orchestration_handoffs
    WHERE recipientItem=? OR sourceItem=? ORDER BY rowid DESC LIMIT 1`,source.id,source.id)
  if (db.get('SELECT 1 FROM orchestration_handoffs WHERE sourceItem=?',source.id))
    throw new Error('此交付仍有接管记录，请核对原接管结果，不能重复移交。')
  const goalId=origin?.goalId ?? randomUUID()
  if (db.required<{n:number}>('SELECT count(*) AS n FROM orchestration_handoffs WHERE goalId=?',goalId).n>=maxHandoffs)
    throw new Error('此交付已达到移交上限，请由原负责人验收。')
  const target=db.required<{botId:string;chatId:string}>(`SELECT t.botId,t.chatId FROM tasks t JOIN orchestration_messages m
    ON m.targetId=t.id AND m.recipient=t.botId WHERE t.id=? AND m.id=?`,childId,messageId)
  if (db.get(`SELECT 1 FROM orchestration_handoffs h JOIN bot_items i ON i.id IN (h.sourceItem,h.recipientItem)
    WHERE h.goalId=? AND i.botId=?`,goalId,target.botId)) throw new Error('不能回派给此交付链上的成员。')
  const recipient=items.create({...target,taskId:childId,title,doneMeans,status:'working',
    ...(input.commitments && {commitments:input.commitments})})
  db.run(`INSERT INTO orchestration_handoffs(goalId,messageId,sourceItem,recipientItem,binding,createdAt,requireReport)
    VALUES(?,?,?,?,?,?,1)`,goalId,messageId,source.id,recipient.id,binding,Date.now())
  // Record only the explicitly addressed criteria, never the recipient's
  // later additions. Both copies are committed with the same invitation.
  if (input.commitments) db.run('INSERT INTO orchestration_handoff_contracts(messageId,criteria) VALUES(?,?)',
    messageId,JSON.stringify(input.commitments))
  db.afterCommit(()=>{items.afterWrite?.(target.botId);ctx.ws.notify()})
  return {itemId:source.id,goalId}
}

// A former coordinator can sign off its own original item after a verified
// return. Never restore dispatch, file, messaging or connector permissions.
export function handoffReview(ctx:Manager) {
  return tool(ctx,'orchestration_handoff_review','接管方通过后验收自己移交前的事项。传最新事项版本、判断与依据。',z.strictObject({
    itemId:ref,version:z.number().int().positive(),reason:body(1600),...request,
  }),args=>once(ctx,'handoff_review',args,async op=>{
    const {ws:{db,botProfiles:{items}},attempt:{task}}=ctx
    const check=()=>{
      const chain=signOff(ctx)
      if (goalFor(ctx)?.itemId!==args.itemId || !writeScope(ctx,chain) || chain.policy.reviewers?.includes(ctx.actorId))
        throw new Error('没有此交付的验收权限。')
      const pending=handoffNotice(db,task.id)
      if (pending) throw new Error(pending)
      if (!itemDelivery(db,args.itemId,true).readyToClose) throw new Error('接管工作、原交付或 PR 尚未通过。')
    }
    check()
    const result=await finalReview(ctx,{itemIds:[args.itemId],runIds:[]})
    return db.transaction(()=>{
      check()
      result.confirm()
      const item=items.update({botId:ctx.actorId,itemId:args.itemId,taskId:task.id,version:args.version,
        status:'done',note:args.reason},result.confirm)
      db.afterCommit(()=>{items.afterWrite?.(ctx.actorId);ctx.ws.notify()})
      return op.save({itemId:item.id,status:item.status,version:item.version})
    })
  }))
}

// This is an explicit hand-back to one sender. Do not derive a shareable
// conclusion from private notes, worker reports or an assistant draft.
export function reportTarget(ctx:Manager) {
  const goal=goalFor(ctx)
  if (!goal) return
  return ctx.ws.db.get<{messageId:string;itemId:string;requireReport:number;version:number;sent:number}>(`
    SELECT h.messageId,i.id AS itemId,h.requireReport,i.version,EXISTS(
      SELECT 1 FROM orchestration_handoff_reports p JOIN tasks t ON t.id=p.sourceId
      WHERE p.messageId=h.messageId AND p.version=i.version AND
        (t.id=? OR t.status='done' AND t.verifiedKey<>'')) AS sent
      FROM orchestration_handoffs h JOIN orchestration_messages m ON m.id=h.messageId
      JOIN bot_items i ON i.id=h.recipientItem JOIN bot_items s ON s.id=h.sourceItem
      JOIN collaboration_roots r ON r.id=m.rootId AND r.stopped=0
      JOIN collaboration_roots a ON a.id=? AND a.stopped=0 AND json_valid(a.policy)
      WHERE NOT EXISTS(SELECT 1 FROM json_each(a.policy,'$.excluded') WHERE value=m.sender)
        AND (h.accepted=1 OR m.targetId=?) AND h.goalId=? AND h.recipientItem=? AND i.botId=? AND i.chatId=?
        AND m.recipient=i.botId AND m.targetBinding=? AND s.status NOT IN ('done','canceled')`,
    ctx.attempt.task.id,ctx.rootId,ctx.attempt.task.id,goal.goalId,goal.itemId,ctx.actorId,ctx.chatId,ctx.binding)
}

export function handoffReport(ctx:Manager) {
  return tool(ctx,'orchestration_handoff_report','本环节验收并结案后，只向原交接人提交可共享的事实与结论，不发送私有记录。',
    z.strictObject({itemId:ref,version:z.number().int().positive(),conclusion:body(1600),...request}),
    args=>once(ctx,'handoff_report',args,async op=>{
      const {db}=ctx.ws
      const check=()=>{
        const chain=signOff(ctx)
        const target=reportTarget(ctx)
        if (!target || !boundTransfer(db,target.messageId) || target.itemId!==args.itemId || !writeScope(ctx,chain) || chain.policy.reviewers?.includes(ctx.actorId))
          throw new Error('没有本次接管的回报权限。')
        if (target.version!==args.version || target.sent) throw new Error('版本已变化或已经提交结论。')
        const item=itemDelivery(db,target.itemId)
        if (!item.complete) throw new Error('请先按本环节要求验收并结案。')
        return {messageId:target.messageId,evidenceVersion:item.evidenceVersion}
      }
      const before=check()
      const reviewed=await finalReview(ctx,{itemIds:[args.itemId],runIds:[]})
      return db.transaction(()=>{
        const current=check()
        reviewed.confirm()
        if (before.messageId!==current.messageId || before.evidenceVersion!==current.evidenceVersion)
          throw new Error('移交证据已变化，请重新核对。')
        db.run(`DELETE FROM orchestration_handoff_reports WHERE messageId=? AND version=?
          AND sourceId IN (SELECT id FROM tasks WHERE status IN ('failed','interrupted','cancelled'))`,current.messageId,args.version)
        db.run(`INSERT INTO orchestration_handoff_reports(messageId,sourceId,version,evidenceVersion,conclusion,createdAt,seal)
          VALUES(?,?,?,?,?,?,?)`,current.messageId,ctx.attempt.task.id,args.version,current.evidenceVersion,args.conclusion,Date.now(),
          reportSeal(current.messageId,ctx.attempt.task.id,current.evidenceVersion,args.conclusion))
        return op.save({itemId:args.itemId,version:args.version,status:'submitted'})
      })
    }))
}

export function handoffSummaries(ctx:Manager,itemIds:string[],refresh=false) {
  if (!itemIds.length || ctx.job || ctx.question) return []
  const {db}=ctx.ws
  const records=db.all<{messageId:string;criteria:string|null;itemId:string;goalId:string;recipientItem:string|null;requireReport:number;
    evidenceVersion:string|null;conclusion:string|null;verified:number}>(`
    SELECT m.id AS messageId,k.criteria,h.sourceItem AS itemId,h.goalId,h.recipientItem,h.requireReport,p.evidenceVersion,p.conclusion,
      t.status='done' AND t.verifiedKey<>'' AND x.taskId IS NOT NULL AS verified FROM orchestration_handoffs h
    JOIN orchestration_messages m ON m.id=h.messageId AND m.sender=?
    JOIN bot_items i ON i.id=h.sourceItem AND i.botId=m.sender AND i.chatId=?
    LEFT JOIN orchestration_handoff_contracts k ON k.messageId=m.id
    LEFT JOIN bot_items child ON child.id=h.recipientItem AND child.botId=m.recipient
    LEFT JOIN orchestration_handoff_reports p ON p.messageId=m.id AND p.version=child.version
    LEFT JOIN tasks t ON t.id=p.sourceId AND t.botId=child.botId AND t.chatId=child.chatId
    LEFT JOIN orchestration_handoff_results x ON x.taskId=t.id
    WHERE h.binding=? AND h.sourceItem IN (SELECT value FROM json_each(?)) ORDER BY h.rowid`,
    ctx.actorId,ctx.chatId,ctx.binding,JSON.stringify(itemIds))
  return records.map(({messageId,criteria,itemId,goalId,recipientItem,requireReport,evidenceVersion,verified,conclusion})=>{
    const item=recipientItem ? itemDelivery(db,recipientItem,refresh) : undefined
    const current=item?.complete && verified && boundTransfer(db,messageId) && evidenceVersion===item.evidenceVersion
    return {itemId,goalId,requireReport:!!requireReport,...(criteria && {commitments:readCommitments(criteria)}),
      conclusion:current?conclusion:undefined}
  })
}
