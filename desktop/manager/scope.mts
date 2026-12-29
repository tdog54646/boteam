import { z } from 'zod'
import { storedJson } from '../../shared/guards.mts'
import { active, authority, body, ref, tool, type Manager } from './context.mts'
import { runItems } from './delivery.mts'

// Focus is a read obligation, not a new grant. The original Run keeps
// its actor, binding and root until the coordinator explicitly resumes it.
export function focus(ctx:Manager,itemId='',runId='') {
  if (!['coordinator','handoff'].includes(ctx.role) || !itemId && !runId) return
  const {db}=ctx.ws
  const chain=active(ctx)
  if (chain.ownerId!==ctx.actorId || !chain.proactive || chain.policy.blocked) return
  if (itemId && (ctx.itemScope && itemId!==ctx.itemScope ||
      !db.get('SELECT 1 FROM bot_items WHERE id=? AND botId=? AND chatId=?',itemId,ctx.actorId,ctx.chatId))) return
  if (runId && !db.get('SELECT 1 FROM orchestration_runs WHERE id=? AND actorId=? AND chatId=? AND binding=?',
      runId,ctx.actorId,ctx.chatId,ctx.binding)) return
  // Only the creating turn may establish this hint. Looking up an old item
  // cannot move it to another project or grant access to a previous session.
  if (itemId && ctx.itemProject) db.run(`INSERT OR IGNORE INTO orchestration_item_projects(itemId,projectKey,sourceId)
    SELECT id,?,taskId FROM bot_items WHERE id=? AND taskId=?`,ctx.itemProject,itemId,ctx.attempt.task.id)
  db.run(`INSERT OR IGNORE INTO orchestration_focus(rootId,actorId,chatId,binding,itemId,runId,sourceId)
    VALUES(?,?,?,?,?,?,?)`,ctx.rootId,ctx.actorId,ctx.chatId,ctx.binding,itemId,runId,ctx.attempt.task.id)
}

function addressedItem(ctx:Manager) {
  if (ctx.itemScope) return ctx.itemScope
  if (ctx.role!=='coordinator') return
  const {db}=ctx.ws
  const address=db.get<{ref:string}>(`SELECT coalesce(json_extract(policy,'$.worker.workRef'),json_extract(policy,'$.manager.workRef')) AS ref FROM collaboration_roots
    WHERE id=? AND json_valid(policy)`,ctx.rootId)?.ref
  if (address?.startsWith('item:')) return db.get<{id:string}>(
    'SELECT id FROM bot_items WHERE number=? AND botId=? AND chatId=?',Number(address.slice(5)),ctx.actorId,ctx.chatId)?.id
  return undefined
}

export function deliveryScope(ctx:Manager,runId?:string) {
  const {db}=ctx.ws
  const runs=db.all<{id:string}>(`SELECT id FROM orchestration_runs
    WHERE (rootId=? OR id IN (SELECT runId FROM orchestration_focus WHERE rootId=? AND actorId=? AND chatId=? AND binding=?))
      AND chatId=? AND actorId=? AND binding=? AND (? IS NULL OR id=?) ORDER BY rowid`,
    ctx.rootId,ctx.rootId,ctx.actorId,ctx.chatId,ctx.binding,ctx.chatId,ctx.actorId,ctx.binding,runId ?? null,runId ?? null)
  const itemIds=new Set(runs.flatMap(r=>runItems(db,r.id,ctx.actorId,ctx.chatId)))
  if (!runId) {
    const selected=addressedItem(ctx)
    if (selected) itemIds.add(selected)
    for (const {itemId} of db.all<{itemId:string}>(`SELECT f.itemId FROM orchestration_focus f
      JOIN bot_items i ON i.id=f.itemId AND i.botId=f.actorId AND i.chatId=f.chatId
      WHERE f.rootId=? AND f.actorId=? AND f.chatId=? AND f.binding=?`,ctx.rootId,ctx.actorId,ctx.chatId,ctx.binding))
      itemIds.add(itemId)
    const local=goalFor(ctx)
    if (local) itemIds.add(local.itemId)
    // A new item is itself a commitment. No Run, dispatch or PR is
    // required. Keep historical items outside an unrelated new request.
    for (const {id} of db.all<{id:string}>(`SELECT DISTINCT i.id FROM collaboration_turns c
      JOIN bot_item_events e ON e.taskId=c.taskId AND e.actor='bot' AND e.kind IN ('created','linked')
      JOIN bot_items i ON i.id=e.itemId AND i.botId=c.actorId
      WHERE c.rootId=? AND c.actorId=? AND i.chatId=? AND (e.kind='created' OR EXISTS(
        SELECT 1 FROM bot_item_links l LEFT JOIN bot_item_pr_purposes p ON p.itemId=l.itemId AND p.ref=l.ref
        WHERE l.itemId=i.id AND l.kind='pr' AND p.purpose IS NOT 'reference'))`,ctx.rootId,ctx.actorId,ctx.chatId))
      itemIds.add(id)
    for (const {id} of db.all<{id:string}>(`SELECT DISTINCT w.itemId AS id FROM orchestration_pr_watches w
      JOIN worker_batches b ON b.id=w.batchId JOIN bot_items i ON i.id=w.itemId AND i.botId=b.actorId AND i.chatId=b.chatId
      WHERE b.actorId=? AND b.chatId=? AND b.binding=? AND b.rootId=?`,ctx.actorId,ctx.chatId,ctx.binding,ctx.rootId))
      itemIds.add(id)
  }
  return {runs,itemIds}
}

// This snapshot lets a Worker return inspect the same earlier obligations
// as its verified originating turn. No text, credentials or authority travel.
const continuitySchema=z.strictObject({
  itemIds:z.array(z.uuid()).max(8),runIds:z.array(z.uuid()).max(8),
  locked:z.boolean(),more:z.boolean(),selectedItem:z.uuid().optional(),
})

export function retainScope(ctx:Manager) {
  const {continuity,attempt:{task},itemProject}=ctx
  if (ctx.role!=='coordinator' || task.managed || !itemProject || continuity?.separate) return
  const explicit=addressedItem(ctx)
  if (!explicit && !continuity) return
  const chain=active(ctx)
  if (chain.kind!=='initial' || chain.policy.initiator!==ctx.actorId || chain.ownerId!==ctx.actorId) return
  // A user comment or a typed item address can establish the first
  // inspection hint on a manual item. An incidental lookup cannot bind
  // prior work to another project, or overwrite a previous association.
  if (explicit) ctx.ws.db.run(`INSERT OR IGNORE INTO orchestration_item_projects(itemId,projectKey,sourceId)
    SELECT i.id,?,? FROM bot_items i WHERE i.id=? AND i.botId=? AND i.chatId=? AND i.taskId=''
      AND NOT EXISTS(SELECT 1 FROM orchestration_run_items a WHERE a.itemId=i.id)
      AND NOT EXISTS(SELECT 1 FROM bot_item_links l WHERE l.itemId=i.id AND l.kind='dispatch')`,
    itemProject,task.id,explicit,ctx.actorId,ctx.chatId)
  if (!continuity) return
  const snapshot=continuitySchema.parse({...continuity,selectedItem:ctx.selectedItem})
  ctx.ws.db.run(`INSERT OR IGNORE INTO orchestration_continuity(rootId,sourceId,actorId,chatId,binding,projectKey,snapshot)
    VALUES(?,?,?,?,?,?,?)`,ctx.rootId,task.id,ctx.actorId,ctx.chatId,ctx.binding,itemProject,JSON.stringify(snapshot))
}

export function restoreScope(ctx:Manager,initialKey:string) {
  const record=ctx.ws.db.get<{projectKey:string;snapshot:string;binding:string}>(`SELECT h.projectKey,h.snapshot,h.binding
    FROM orchestration_continuity h JOIN tasks t ON t.id=h.sourceId AND t.botId=h.actorId AND t.chatId=h.chatId
    JOIN collaboration_turns c ON c.taskId=t.id AND c.rootId=h.rootId AND c.kind='initial'
    WHERE h.rootId=? AND h.actorId=? AND h.chatId=? AND t.verifiedKey<>'' AND t.status='done'`,
    ctx.rootId,ctx.actorId,ctx.chatId)
  if (!record) return
  const result=continuitySchema.safeParse(storedJson(record.snapshot))
  if (!result.success || record.binding!==ctx.binding || record.projectKey!==ctx.itemProject && record.projectKey!==initialKey)
    throw new Error('原核对范围、项目或账号已变化，请重新核实。')
  const {selectedItem,...prior}=result.data
  if (selectedItem && (!prior.itemIds.includes(selectedItem) || !ctx.ws.db.get(`SELECT 1 FROM orchestration_focus
      WHERE rootId=? AND actorId=? AND chatId=? AND binding=? AND itemId=?`,ctx.rootId,ctx.actorId,ctx.chatId,ctx.binding,selectedItem)))
    throw new Error('原交付事项的关联已变化。')
  ctx.continuity=prior
  ctx.selectedItem=selectedItem
}

// Only the inspection path inherits an unresolved prior request. This
// fallback is never used by uniqueItem, bindHandoff or the job scheduler.
export function inspectionScope(ctx:Manager,runId?:string) {
  const scope=deliveryScope(ctx,runId)
  const prior=ctx.continuity
  if (runId || !prior || prior.separate || ctx.selectedItem || ctx.itemScope ||
      prior.itemIds.some(id=>scope.itemIds.has(id)) || scope.runs.some(run=>prior.runIds.includes(run.id)))
    return {...scope,needsSelection:false}
  for (const id of prior.itemIds) {
    if (ctx.ws.db.get('SELECT 1 FROM bot_items WHERE id=? AND botId=? AND chatId=?',
        id,ctx.actorId,ctx.chatId)) scope.itemIds.add(id)
  }
  for (const id of prior.runIds) {
    if (!scope.runs.some(r=>r.id===id) && ctx.ws.db.get(`SELECT 1 FROM orchestration_runs r
        JOIN orchestration_run_scopes s ON s.runId=r.id AND s.rootId=r.rootId
        JOIN collaboration_roots c ON c.id=r.rootId AND c.stopped=0 AND c.ownerId=r.actorId
        WHERE r.id=? AND r.chatId=? AND r.actorId=? AND r.binding=? AND s.projectKey=?`,
        id,ctx.chatId,ctx.actorId,ctx.binding,ctx.itemProject ?? null)) scope.runs.push({id})
  }
  return {...scope,needsSelection:prior.more || prior.itemIds.length+prior.runIds.length>1}
}

export function requestScopeTool(ctx:Manager) {
  return tool(ctx,'orchestration_request_scope','判断用户在续办哪件事。continue 选择 priorDelivery 中的 itemId 或 runId，仅核对，不启动工作。独立话题用 separate 写明理由，不改变旧责任或权限。',
    z.strictObject({relation:z.enum(['continue','separate']),itemId:ref.optional(),runId:ref.optional(),reason:body(600).optional()}),args=>{
      authority(ctx)
      const prior=ctx.continuity
      if (!prior || ctx.itemScope || ctx.role!=='coordinator' || ctx.attempt.task.managed)
        throw new Error('请在有可核实历史工作的用户回合选择。')
      const current=deliveryScope(ctx)
      if (args.relation==='separate') {
        if (prior.locked || !args.reason || args.itemId || args.runId || current.itemIds.size || current.runs.length)
          throw new Error('不能移除本次已指定、读取或建立的交付责任。')
        prior.separate=true
        return {relation:args.relation,priorPreserved:true}
      }
      if (!!args.itemId===!!args.runId || prior.separate) throw new Error('请选择一份既有交付。')
      const available=inspectionScope(ctx)
      if (args.itemId && (!prior.itemIds.includes(args.itemId) || !available.itemIds.has(args.itemId)) ||
          args.runId && (!prior.runIds.includes(args.runId) || !available.runs.some(r=>r.id===args.runId)))
        throw new Error('该事项或计划不在当前项目的核对范围。')
      focus(ctx,args.itemId,args.runId)
      ctx.selectedItem=args.itemId
      return {relation:args.relation,itemId:args.itemId,runId:args.runId,resumed:false}
    })
}

export function goalFor(ctx:Manager) {
  const selected=ctx.itemScope ?? ctx.selectedItem ?? null
  return ctx.ws.db.get<{goalId:string;itemId:string;receiving:number}>(`SELECT h.goalId,
    CASE WHEN m.sender=? THEN h.sourceItem ELSE h.recipientItem END AS itemId,m.recipient=? AS receiving
    FROM orchestration_handoffs h JOIN orchestration_messages m ON m.id=h.messageId
    JOIN bot_items i ON i.id=CASE WHEN m.sender=? THEN h.sourceItem ELSE h.recipientItem END
    WHERE (m.rootId=? OR h.recipientItem=? OR h.sourceItem=?) AND i.botId=? AND i.chatId=? AND (m.sender=? AND h.binding=? OR m.recipient=? AND m.targetBinding=?)
    ORDER BY h.rowid DESC LIMIT 1`,ctx.actorId,ctx.actorId,ctx.actorId,ctx.rootId,selected,selected,ctx.actorId,ctx.chatId,
    ctx.actorId,ctx.binding,ctx.actorId,ctx.binding)
}
