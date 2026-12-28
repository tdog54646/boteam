import { z } from 'zod'
import type { Database } from '../database.mts'

export const proofSource=z.enum(['report','artifact','github','independent'])
  .describe('不同来源或样本各自用 report，逐份验收。independent 仅用于同一交付还需另一人复核，标在原任务上。')
export type ProofSource=z.output<typeof proofSource>
export function evidenceSource(db:Database,taskId:string) {
  const row=db.get<{source:string}>('SELECT source FROM orchestration_proof_sources WHERE taskId=?',taskId)
  return row && proofSource.parse(row.source)
}

export const expectation=(acceptance?:string,items?:string[],source?:ProofSource)=>
  acceptance ?? (items ? '逐项核对验收条件与独立证据' : source && '核实交付物与指定证据来源 '+source)

export const criteria=(db:Database, taskId:string)=>
  db.get<{acceptance:string}>('SELECT acceptance FROM orchestration_criteria WHERE taskId=?',taskId)?.acceptance

export function registerCriteria(db:Database,taskId:string,acceptance:string,source?:ProofSource) {
  const saved=criteria(db,taskId)
  if (saved && saved!==acceptance) throw new Error('派发不能覆盖原任务的验收标准。')
  if (!saved) db.run('INSERT INTO orchestration_criteria(taskId,acceptance) VALUES(?,?)',taskId,acceptance)
  if (source) {
    const original=evidenceSource(db,taskId)
    if (original && original!==source) throw new Error('不能覆盖原验收的证据来源。')
    if (!original) db.run('INSERT INTO orchestration_proof_sources(taskId,source) VALUES(?,?)',taskId,source)
  }
}

// Two primary deliveries started together need two accept/rework decisions.
// A verification attached as evidence is reviewed with the original. Never
// rewrite a persisted execution plan, including on late adoption of a Run.
export function reviewParallel(db:Database,itemId:string,added:string[]) {
  if (!added.length) return
  const parts=db.all<{taskId:string;batchId:string}>(`SELECT DISTINCT d.taskId,j.batchId
    FROM bot_item_links l JOIN worker_jobs j ON j.id=l.ref
      JOIN orchestration_dispatches d ON d.id=j.id JOIN orchestration_tasks t ON t.id=d.taskId
      LEFT JOIN orchestration_proof_sources parent ON parent.taskId=t.parentId
    WHERE l.itemId=? AND l.kind='dispatch' AND j.depth=1 AND d.questionId IS NULL
      AND j.batchId IN (SELECT batchId FROM worker_jobs WHERE id IN (SELECT value FROM json_each(?)))
      AND json_extract(j.spec,'$.reviewOf') IS NULL
      AND (parent.source IS NOT 'independent' OR json_extract(j.spec,'$.mode') NOT IN ('verify','review'))`,
    itemId,JSON.stringify(added))
  for (const group of Map.groupBy(parts,p=>p.batchId).values()) if (group.length>1)
    for (const {taskId} of group) if (!criteria(db,taskId)) registerCriteria(db,taskId,'逐份核对并行交付的原始报告与证据','report')
}
