import { z } from 'zod'
import { storedJson } from '../../shared/guards.mts'
import type { Database } from '../database.mts'
import type { WorkerReport } from '../workers/plan.mts'
import { body, hash } from './context.mts'

const keyOf=(key:string)=>key.normalize('NFKC').toLowerCase()

export const requestedFacts=z.array(z.strictObject({
  key:body(80),expected:body(240).optional(),
})).min(1).max(16).refine(list=>new Set(list.map(f=>keyOf(f.key))).size===list.length)
type Facts=z.output<typeof requestedFacts>
type Report=Extract<WorkerReport,{type:'worker_done'}>

export function requiredFacts(db:Database,taskId:string) {
  const row=db.get<{facts:string}>('SELECT facts FROM orchestration_fact_requirements WHERE taskId=?',taskId)
  return row ? requestedFacts.parse(storedJson(row.facts)) : undefined
}

export function requireFacts(db:Database,taskId:string,values:Facts,independent:boolean) {
  if (!independent && values.some(f=>!f.expected))
    throw new Error('未知事实必须选择独立复核，已知事实请明确预期值。')
  const original=requiredFacts(db,taskId)
  if (original && hash(original)!==hash(values)) throw new Error('不能覆盖已登记的事实。')
  if (!original) db.run('INSERT INTO orchestration_fact_requirements(taskId,facts) VALUES(?,?)',taskId,JSON.stringify(values))
}

// Give each reader field names only. Never supply the expected answer or
// another worker's extracted values as part of the verification prompt.
export function factKeys(db:Database,taskId:string) {
  const subject=db.get<{id:string}>(`SELECT coalesce(s.taskId,t.parentId) AS id FROM orchestration_tasks t
    LEFT JOIN orchestration_dispatches d ON d.taskId=t.id LEFT JOIN worker_jobs j ON j.id=d.id
    LEFT JOIN orchestration_dispatches s ON s.id=json_extract(j.spec,'$.reviewOf')
    WHERE t.id=? AND json_extract(j.spec,'$.mode') IN ('verify','review')
    ORDER BY d.rowid DESC LIMIT 1`,taskId)
  const own=requiredFacts(db,taskId)
  const target=subject?.id ? requiredFacts(db,subject.id) : undefined
  if (!own && !target) return
  return [...new Set([...(own ?? []),...(target ?? [])].map(f=>f.key))]
}

// The quote must contain the whole value. Word boundaries retain units
// such as “9600分” but exclude 19600 and 9600.55. ICU separates signs and
// hyphens, so also reject fragments of signed amounts and compound IDs.
const words=new Intl.Segmenter('zh-CN',{granularity:'word'})
function quotesValue(evidence:string|undefined,value:string) {
  if (!evidence || !value) return false
  const segments=words.segment(evidence)
  for (let start=evidence.indexOf(value);start>=0;start=evidence.indexOf(value,start+1)) {
    const end=start+value.length
    if (segments.containing(start)?.index!==start || end<evidence.length && segments.containing(end)?.index!==end) continue
    if ('-+−－＋'.includes(evidence[start-1] ?? ' ') || '-－'.includes(evidence[end] ?? ' ')) continue
    return true
  }
  return false
}

function observed(report:Report,key:string) {
  const entries=report.facts?.filter(o=>keyOf(o.key)===keyOf(key))
  const fact=entries?.[0]
  if (!fact || entries?.length!==1 || !quotesValue(report.evidence?.[fact.evidenceIndex-1],fact.value))
    throw new Error('事实缺失、冲突或引用的证据中没有原值。请核对 '+key)
  return fact.value
}

// Only exact identifiers and recorded values are machine-checkable. The
// manager still needs to read the evidence and justify why it is relevant.
export function checkFacts(db:Database,taskId:string,report:Report,review?:Report) {
  for (const {key,expected} of requiredFacts(db,taskId) ?? []) {
    const value=observed(report,key)
    if (expected!==undefined && expected!==value) throw new Error('事实与已登记的预期不一致，请核对 '+key)
    if (review ? observed(review,key)!==value : !expected) throw new Error('独立核验与交付事实不一致，请核对 '+key)
  }
}
