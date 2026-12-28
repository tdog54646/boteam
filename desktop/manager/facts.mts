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
  const first=value.charAt(0).normalize('NFKC')
  for (let start=evidence.indexOf(value);start>=0;start=evidence.indexOf(value,start+1)) {
    const end=start+value.length
    if (segments.containing(start)?.index!==start || end<evidence.length && segments.containing(end)?.index!==end) continue
    if ('-+−－＋'.includes(evidence[start-1] ?? ' ') || '-－'.includes(evidence[end] ?? ' ')) continue
    // A minus sign can be separated from its magnitude by whitespace.
    if (first>='0' && first<='9') {
      const sign=evidence.slice(0,start).trimEnd().at(-1)?.normalize('NFKC')
      if (sign==='-' || sign==='−') continue
    }
    return true
  }
  return false
}

// A Worker can volunteer observations beyond the requested keys. These
// still need valid citations, including in the independent reader's report.
export function citedValues(report:Pick<Report,'facts'|'evidence'>) {
  const values=new Map<string,string>()
  for (const {key,value,evidenceIndex} of report.facts ?? []) {
    const name=keyOf(key)
    if (values.has(name) || !quotesValue(report.evidence?.[evidenceIndex-1],value))
      throw new Error('事实冲突或引用的证据中没有原值。请核对 '+key)
    values.set(name,value)
  }
  return values
}

// Only exact identifiers and recorded values are machine-checkable. The
// manager still needs to read the evidence and justify why it is relevant.
export function checkFacts(db:Database,taskId:string,report:Report,review?:Report) {
  const facts=citedValues(report)
  const independent=review && citedValues(review)
  for (const {key,expected} of requiredFacts(db,taskId) ?? []) {
    const name=keyOf(key)
    const value=facts.get(name)
    if (value===undefined) throw new Error('事实缺失。请核对 '+key)
    if (expected!==undefined && expected!==value) throw new Error('事实与已登记的预期不一致，请核对 '+key)
    if (independent ? independent.get(name)!==value : !expected) throw new Error('独立核验与交付事实不一致，请核对 '+key)
  }
}
