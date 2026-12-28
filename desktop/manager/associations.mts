import type { Database } from '../database.mts'
import { pullRequest } from '../../shared/pull-request-ref.mts'
import { workReferences } from '../../shared/work-references.mts'

function mentioned(text:string) {
  // Parse typed addresses only. Never turn prose into an assignment, a
  // remote request, evidence, or permission to accept a change.
  return workReferences(text).filter(ref=>ref.startsWith('pr:')).map(ref=>ref.slice(3))
}

export function recordHint(db:Database,dispatchId:string,origin:string,ref:string,repository?:string) {
  const pr=pullRequest(ref)?.ref ?? (repository && /^[1-9]\d{0,11}$/.test(ref) ? pullRequest(repository+'#'+ref)?.ref : undefined)
  if (pr) db.run('INSERT OR IGNORE INTO orchestration_pr_hints VALUES(?,?,?)',dispatchId,pr,origin)
}

export function reportHints(db:Database,dispatchId:string,body:string,evidence:string[],repository?:string) {
  for (const ref of mentioned(body)) recordHint(db,dispatchId,'report',ref,repository)
  for (const entry of evidence) for (const ref of mentioned(entry)) recordHint(db,dispatchId,'evidence',ref,repository)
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
export function candidatesFor(db:Database,itemId:string|null,taskIds:string[]) {
  const hints=taskIds.length ? db.all<Hint>(`SELECT h.pr,h.dispatchId,h.origin,v.head,v.repository
    FROM orchestration_pr_hints h JOIN orchestration_dispatches d ON d.id=h.dispatchId
    LEFT JOIN orchestration_report_heads v ON v.dispatchId=d.id
    WHERE d.taskId IN (SELECT value FROM json_each(?)) ORDER BY h.rowid`,JSON.stringify(taskIds)) : []
  if (itemId) {
    const row=db.required<{doneMeans:string}>('SELECT doneMeans FROM bot_items WHERE id=?',itemId)
    for (const ref of mentioned(row.doneMeans)) if (pullRequest(ref))
      hints.push({pr:ref,dispatchId:null,origin:'criterion',head:null,repository:null})
  }
  const seen=new Set<string>()
  return hints.flatMap(h=>{
    if (seen.has(h.pr) || pullRequest(h.pr)?.ref!==h.pr) return []
    seen.add(h.pr)
    const match=db.get<{dispatchId:string}>(`SELECT dispatchId FROM orchestration_worker_prs
      WHERE pr=? AND dispatchId IN (SELECT id FROM orchestration_dispatches WHERE taskId IN (SELECT value FROM json_each(?)))`,
      h.pr,JSON.stringify(taskIds))
    const link=itemId ? db.get<{purpose:string}>(`SELECT purpose FROM bot_item_pr_purposes WHERE itemId=? AND ref=?`,itemId,h.pr) : undefined
    const decision=db.get<{purpose:string;reason:string}>(`SELECT purpose,reason FROM orchestration_pr_decisions
      WHERE pr=? AND (itemId=? OR dispatchId=?) ORDER BY rowid DESC LIMIT 1`,h.pr,itemId,h.dispatchId)
    const status=match?'verified':link?.purpose ?? (decision?.purpose==='reference'?'reference':'unconfirmed')
    return [{itemId,pr:h.pr,status,reason:decision?.reason,dispatchId:match?.dispatchId ?? h.dispatchId,
      origins:[...new Set(hints.filter(c=>c.pr===h.pr).map(c=>c.origin))],
      reportedHead:h.head ?? undefined,sameRepository:h.repository ? h.pr.startsWith(h.repository+'#') : undefined}]
  })
}

export type Candidate=ReturnType<typeof candidatesFor>[number]

export function unresolved(candidates:Candidate[]) {
  return candidates.filter(c=>c.status==='unconfirmed').map(({itemId,dispatchId,pr})=>({
    itemId,dispatchId,pr,purpose:'unconfirmed',event:'unconfirmed',next:'confirm_purpose',passed:false,blocker:'待负责人确认 PR 用途',
  }))
}
