import type { Database } from '../database.mts'
import { commitments, readCommitments } from '../bot-item-commitments.mts'
import { pullRequest } from '../../shared/pull-request-ref.mts'
import { claimKey, mentioned, mentionsPr, provisional } from './pr-claims.mts'

// A request can name several PRs without selecting a single work address.
// Keep candidates within the initiating actor's chat. Other agents receive
// only what the manager explicitly included in their invitation.
export function requestHints(db:Database,taskId:string,itemId:string) {
  if (!taskId || !db.get("SELECT 1 FROM sqlite_master WHERE name='orchestration_item_pr_hints'")) return
  db.run(`INSERT OR IGNORE INTO orchestration_item_pr_hints(rootId,itemId,pr)
    SELECT c.rootId,i.id,CASE WHEN p.value LIKE 'pr:%#%' THEN substr(p.value,4) ELSE p.value END FROM collaboration_turns c
      JOIN collaboration_roots r ON r.id=c.rootId AND r.stopped=0 AND json_valid(r.policy)
      JOIN bot_items i ON i.id=? AND i.botId=c.actorId AND i.chatId=r.chatId
      JOIN json_each(coalesce(json_extract(r.policy,'$.worker.prHints'),json_extract(r.policy,'$.manager.prHints'))) p
    WHERE c.taskId=? AND json_extract(r.policy,'$.initiator')=i.botId AND json_extract(r.policy,'$.manager') IS NOT NULL
      AND p.type='text' AND (p.value LIKE 'pr:%' OR p.value LIKE 'github:%')`,itemId,taskId)
}

export function recordHint(db:Database,dispatchId:string,origin:string,ref:string,repository?:string) {
  const pr=claimKey(ref,repository)
  if (pr) db.run('INSERT OR IGNORE INTO orchestration_pr_hints VALUES(?,?,?)',dispatchId,pr,origin)
}

export function reportHints(db:Database,dispatchId:string,body:string,evidence:string[],repository?:string,declared:string[]=[]) {
  const report=mentioned(body),sources=evidence.flatMap(mentioned)
  const explicit=new Set(declared.flatMap(raw=>pullRequest(raw)?.ref ?? []))
  const normalize=(ref:string)=>ref.startsWith('github:') && explicit.has(ref.slice(7)) ? ref.slice(7) : ref
  for (const ref of explicit) recordHint(db,dispatchId,'declaration',ref)
  for (const ref of report) recordHint(db,dispatchId,'report',normalize(ref),repository)
  for (const ref of sources) recordHint(db,dispatchId,'evidence',normalize(ref),repository)
  if (!report.length && !sources.length && !declared.length && [body,...evidence].some(mentionsPr))
    recordHint(db,dispatchId,'report','pr:?')
  // Carry only provisional addresses across a verified parent/child join.
  // A child's checkout, commit, prose and privileges never certify its parent.
  db.run(`INSERT OR IGNORE INTO orchestration_pr_hints(dispatchId,pr,origin)
    SELECT parent.id,h.pr,'nested' FROM worker_jobs parent
    JOIN worker_batches b ON b.parentJobId=parent.id AND b.rootId=parent.rootId AND b.state<>'cancelled'
    JOIN worker_jobs j ON j.batchId=b.id AND j.rootId=parent.rootId AND j.depth=parent.depth+1 AND j.state='succeeded'
    JOIN orchestration_dispatches d ON d.id=j.id AND d.questionId IS NULL
    JOIN orchestration_pr_hints h ON h.dispatchId=d.id
    WHERE parent.id=? AND EXISTS(SELECT 1 FROM worker_dispatches w JOIN tasks t ON t.id=w.taskId
      WHERE w.jobId=j.id AND w.role IN ('work','resume') AND w.report IS NOT NULL AND t.status='done' AND t.verifiedKey<>'')`,dispatchId)
}

export function unlinkedPullRequests(db:Database,runId:string) {
  return db.all<{pr:string;dispatchId:string}>(`SELECT p.pr,p.dispatchId
    FROM orchestration_worker_prs p JOIN orchestration_dispatches d ON d.id=p.dispatchId
    JOIN orchestration_tasks t ON t.id=d.taskId WHERE t.runId=?
      AND NOT EXISTS(SELECT 1 FROM bot_item_links l WHERE l.kind='dispatch' AND l.ref=d.id)`,runId)
}

export function unassignedWork(db:Database,runIds:string[]) {
  if (!runIds.length) return []
  return db.all<{dispatchId:string;runId:string;taskId:string}>(`SELECT d.id AS dispatchId,t.runId,t.id AS taskId
    FROM orchestration_tasks t JOIN orchestration_dispatches d ON d.taskId=t.id
    WHERE t.runId IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM orchestration_run_items i WHERE i.runId=t.runId)
      AND NOT EXISTS (SELECT 1 FROM bot_item_links l WHERE l.kind='dispatch' AND l.ref=d.id)
    ORDER BY d.rowid`,JSON.stringify(runIds))
}

type Hint={pr:string;dispatchId:string|null;origin:string;head:string|null;repository:string|null}

// Only structured commitments can disambiguate a short PR in the item's
// own brief. A receipt-only item created in the handoff turn may repeat
// an address assigned by the original request and the signed contract.
// A Worker, an older item or two repositories with the same number need
// an independent decision. No address here grants access or proves delivery.
function assignedMentions(db:Database,itemId:string,hints:Hint[],delegated:Set<string>,sameTurn:boolean) {
  const terms=commitments(db,itemId)
  const receipt=sameTurn && terms.length>0 && terms.every(t=>t.source==='manager')
  const local=new Set(terms.flatMap(t=>t.source==='github'?[t.pr]:[]))
  const canonical=(ref:string)=>ref.startsWith('github:')?ref.slice(7):ref
  const requested=new Set(hints.filter(h=>h.origin==='request').map(h=>canonical(h.pr)))
  const known=new Set([...local,...delegated,...hints.map(h=>canonical(h.pr)).filter(ref=>ref.includes('#'))])
  if (hints.some(h=>h.pr.startsWith('pr:'))) for (const {ref} of db.all<{ref:string}>(
    "SELECT ref FROM bot_item_links WHERE itemId=? AND kind='pr'",itemId)) known.add(ref)
  const result=new Map<string,string>()
  for (const {origin,pr} of hints) {
    if (origin!=='criterion' && origin!=='request') continue
    let target=canonical(pr)
    if (target.startsWith('pr:')) {
      const matches=[...known].filter(ref=>ref.endsWith('#'+target.slice(3)))
      if (matches.length!==1) continue
      target=matches[0]!
    }
    if (local.has(target) || receipt && delegated.has(target) && (requested.has(target) || requested.has(pr)))
      result.set(pr,target)
  }
  return result
}

export function candidatesFor(db:Database,itemId:string|null,taskIds:string[]) {
  const hints=taskIds.length ? db.all<Hint>(`SELECT h.pr,h.dispatchId,h.origin,v.head,v.repository
    FROM orchestration_pr_hints h JOIN orchestration_dispatches d ON d.id=h.dispatchId
    LEFT JOIN orchestration_report_heads v ON v.dispatchId=d.id AND h.origin<>'nested'
    WHERE d.taskId IN (SELECT value FROM json_each(?)) ORDER BY h.rowid`,JSON.stringify(taskIds)) : []
  if (itemId) {
    // A decision on one of several items covers that proposal for this
    // request only. Independently reported links still need their own proof.
    for (const {pr} of db.all<{pr:string}>(`SELECT DISTINCT h.pr FROM orchestration_item_pr_hints h
      WHERE h.itemId=? AND NOT EXISTS(SELECT 1 FROM orchestration_item_pr_hints other
        JOIN bot_item_pr_purposes p ON p.itemId=other.itemId AND p.ref=other.pr
        LEFT JOIN bot_item_unconfirmed_prs u ON u.itemId=p.itemId AND u.ref=p.ref
        WHERE other.rootId=h.rootId AND other.pr=h.pr AND other.itemId<>h.itemId AND u.ref IS NULL)
        AND NOT EXISTS(SELECT 1 FROM orchestration_item_pr_hints other
          JOIN orchestration_pr_decisions d ON d.itemId=other.itemId AND d.pr=other.pr AND d.dispatchId IS NULL
          WHERE other.rootId=h.rootId AND other.pr=h.pr AND other.itemId<>h.itemId)
      ORDER BY h.rowid`,itemId))
      hints.push({pr,dispatchId:null,origin:'request',head:null,repository:null})
    const row=db.required<{doneMeans:string}>('SELECT doneMeans FROM bot_items WHERE id=?',itemId)
    for (const ref of mentioned(row.doneMeans))
      hints.push({pr:ref,dispatchId:null,origin:'criterion',head:null,repository:null})
    for (const {pr} of db.all<{pr:string}>(`SELECT ref AS pr FROM bot_item_unconfirmed_prs WHERE itemId=?
      UNION SELECT pr FROM orchestration_pr_decisions WHERE itemId=? AND dispatchId IS NULL`,itemId,itemId))
      if (!hints.some(h=>h.pr===pr)) hints.push({pr,dispatchId:null,origin:'link',head:null,repository:null})
  }
  const contract=itemId && hints.length ? db.get<{criteria:string;sameTurn:number}>(`SELECT k.criteria,i.taskId=m.sourceId AS sameTurn
    FROM orchestration_handoffs h JOIN orchestration_handoff_contracts k ON k.messageId=h.messageId
    JOIN orchestration_messages m ON m.id=h.messageId JOIN bot_items i ON i.id=h.sourceItem AND i.botId=m.sender
    WHERE h.sourceItem=? AND h.accepted=1 AND h.requireReport=1`,itemId) : undefined
  const delegated=new Set(contract ? readCommitments(contract.criteria).flatMap(c=>c.source==='github'?[c.pr]:[]) : [])
  const assignedRefs=itemId && (contract?.sameTurn || hints.some(h=>!h.dispatchId && h.pr.startsWith('pr:')))
    ? assignedMentions(db,itemId,hints,delegated,!!contract?.sameTurn) : undefined
  const seen=new Set<string>()
  return hints.flatMap(h=>{
    const uncertain=provisional(h.pr)
    const key=uncertain ? JSON.stringify([h.pr,h.dispatchId]) : h.pr
    if (seen.has(key) || claimKey(h.pr)!==h.pr) return []
    seen.add(key)
    const resolution=db.get<{purpose:string;reason:string;resolvedPr:string|null}>(`SELECT purpose,reason,resolvedPr FROM orchestration_pr_decisions
      WHERE pr=? AND (itemId=? OR dispatchId=?) AND (?=0 OR dispatchId IS ?) ORDER BY rowid DESC LIMIT 1`,
      h.pr,itemId,h.dispatchId,Number(uncertain),h.dispatchId)
    const origins=[...new Set(hints.filter(c=>c.pr===h.pr && (!uncertain || c.dispatchId===h.dispatchId)).map(c=>c.origin))]
    const typed=!resolution && origins.every(origin=>origin==='request'||origin==='criterion') ? assignedRefs?.get(h.pr) : undefined
    const resolvedPr=resolution?.resolvedPr ?? (typed && h.pr.startsWith('pr:') ? typed : undefined)
    const identity=resolvedPr ?? (h.pr.startsWith('github:')?h.pr.slice(7):h.pr)
    const match=db.get<{dispatchId:string}>(`SELECT dispatchId FROM orchestration_worker_prs
      WHERE pr=? AND dispatchId IN (SELECT id FROM orchestration_dispatches WHERE taskId IN (SELECT value FROM json_each(?)))`,
      identity,JSON.stringify(taskIds))
    const link=itemId ? db.get<{purpose:string}>(`SELECT CASE WHEN u.ref IS NOT NULL THEN 'unconfirmed' ELSE p.purpose END AS purpose
      FROM bot_item_pr_purposes p LEFT JOIN bot_item_unconfirmed_prs u USING(itemId,ref)
      WHERE p.itemId=? AND p.ref=?`,itemId,identity) : undefined
    // Local links and Worker output always take precedence. An assigned
    // hint requires both an authenticated receipt and live downstream proof.
    const assigned=delegated.has(identity) && (typed===identity || origins.length===1 && origins[0]==='request')
    const status=match?'verified':link?.purpose ?? (resolution?.purpose==='reference' || resolution?.purpose==='issue' ?
      resolution.purpose : assigned?'delegated':'unconfirmed')
    return [{itemId,pr:h.pr,status,reason:resolution?.reason,dispatchId:match?.dispatchId ?? h.dispatchId,origins,
      ...(resolvedPr && {resolvedPr}),reportedHead:h.head ?? undefined,
      sameRepository:h.repository && pullRequest(identity) ? identity.startsWith(h.repository+'#') : undefined}]
  })
}

export type Candidate=ReturnType<typeof candidatesFor>[number]

export function unresolved(candidates:Candidate[]) {
  return candidates.filter(c=>c.status==='unconfirmed').map(({itemId,dispatchId,pr})=>({
    itemId,dispatchId,pr,purpose:'unconfirmed',event:'unconfirmed',next:provisional(pr)?'identify_pr':'confirm_purpose',passed:false,blocker:'待负责人确认 PR 用途',
  }))
}
