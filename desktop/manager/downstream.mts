import { collaboration } from '../collaboration.mts'
import { supervisor, verifyProjectFolder, workerAccount } from '../workers/access.mts'
import { sourceDirectory, verifyPath } from '../workers/directory.mts'
import { jobFor, sessionFor } from '../workers/store.mts'
import type { Manager } from './context.mts'
import { itemDelivery } from './delivery.mts'
import { boundTransfer, maxHandoffs } from './transfer.mts'

// A read-only proof reader has no approval, messaging or launch capability.
// A downstream read must use a finished, verified turn, never the caller's
// in-progress exception for a read or review in its own native turn.
export type EvidenceReader=Pick<Manager,'ws'|'rootId'|'actorId'|'chatId'|'binding'> & {attempt:{task:{id:string}}}

type Link={messageId:string;goalId:string;actorId:string;chatId:string;itemId:string;rootId:string;
  targetId:string;binding:string;accountId:string;version:number;sourceId:string|null}

export function downstreamOwners(ctx:Manager,items:string[]) {
  const {ws,ws:{db}}=ctx
  const owners=[]
  for (const origin of items) {
    let parent=origin,actor=ctx.actorId,chat=ctx.chatId,binding=ctx.binding,goal=''
    const seen=new Set([actor])
    for (let depth=0;;depth++) {
      const edges=db.all<Link>(`SELECT h.messageId,h.goalId,m.recipient AS actorId,m.targetId,m.rootId,
          m.targetBinding AS binding,i.chatId,i.id AS itemId,i.version,b.accountId,p.sourceId
        FROM orchestration_handoffs h JOIN orchestration_messages m ON m.id=h.messageId
        JOIN bot_items i ON i.id=h.recipientItem AND i.botId=m.recipient AND i.status='done'
        JOIN bot_items s ON s.id=h.sourceItem AND s.botId=m.sender
        JOIN bots b ON b.id=i.botId
        LEFT JOIN orchestration_handoff_reports p ON p.messageId=m.id AND p.version=i.version
        WHERE h.sourceItem=? AND m.sender=? AND s.chatId=? AND h.binding=? LIMIT 2`,parent,actor,chat,binding)
      const state=itemDelivery(db,parent,true)
      if (!state.handoff.count) break
      const edge=edges[0]
      if (depth>=maxHandoffs || !state.handoff.complete || edges.length!==1 || !edge ||
          seen.has(edge.actorId) || goal && edge.goalId!==goal || !boundTransfer(db,edge.messageId))
        throw new Error('接管关系或回执已变更。')
      const chain=collaboration(db,edge.targetId)
      if (!chain?.proactive || chain.actorId!==edge.actorId || chain.rootId!==edge.rootId || chain.kind!=='handoff' ||
          chain.policy.blocked || chain.policy.excluded.includes(edge.actorId))
        throw new Error('接管授权已撤销。')
      supervisor(ws,edge.chatId,edge.actorId,workerAccount(ws,edge.accountId,edge.binding))
      seen.add(edge.actorId)
      owners.push({...edge,origin,evidenceVersion:state.evidenceVersion})
      parent=edge.itemId
      actor=edge.actorId
      chat=edge.chatId
      binding=edge.binding
      goal=edge.goalId
    }
  }
  return owners
}

export type DownstreamOwner=ReturnType<typeof downstreamOwners>[number]

export function proofReader(ws:Manager['ws'],owner:DownstreamOwner):EvidenceReader {
  const {rootId,actorId,chatId,binding}=owner
  return {ws,rootId,actorId,chatId,binding,attempt:{task:{id:''}}}
}

// Only a signed delivery's original project can be inspected. Never resolve
// it against the upstream caller's cwd, selected repository or credentials.
export async function verifyDownstreamSource(ws:Manager['ws'],owner:DownstreamOwner,dispatchId:string) {
  const {db}=ws
  const {actorId,chatId,binding,accountId}=owner
  const session=sessionFor(db,jobFor(db,dispatchId).sessionId)
  const bot=supervisor(ws,chatId,actorId,workerAccount(ws,accountId,binding))
  const row=db.required<{cwd:string}>(`SELECT t.cwd FROM threads t JOIN worker_batches b
      ON b.chatId=t.chatId AND b.actorId=t.botId AND b.binding=? AND b.cwd=t.cwd
    JOIN worker_jobs j ON j.batchId=b.id
    WHERE t.chatId=? AND t.botId=? AND t.accountId=? AND j.id=?`,binding,chatId,actorId,accountId,dispatchId)
  if (session.ownerId!==actorId || session.chatId!==chatId || !session.sourceIdentity)
    throw new Error('接管工作区归属已变更。')
  const primary=await sourceDirectory(db,ws.root,{bot,chatId},row.cwd,false)
  verifyProjectFolder(db,dispatchId,chatId,session.source,primary)
  await verifyPath(session.source,session.sourceIdentity)
}
