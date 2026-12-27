import { z } from 'zod'
import { storedJson } from '../../shared/guards.mts'
import type { Database } from '../database.mts'
import { workerAccount } from '../workers/access.mts'
import { artifactVersion, checkout } from '../workers/directory.mts'
import { parseReport } from '../workers/plan.mts'
import { jobFor, sessionFor } from '../workers/store.mts'
import { active, body, hash, type Manager } from './context.mts'

const normalized=(text:string)=>text.normalize('NFKC').toLowerCase().trim()
export const requirementsSchema=z.array(body(400)).min(1).max(16)
  .refine(values=>new Set(values.map(normalized)).size===values.length)
const index=z.number().int().min(1).max(16)
export const evidenceChecks=z.array(z.strictObject({criterion:index,evidenceIndex:index,reason:body(500)})).min(1).max(16)
export type Checks=z.output<typeof evidenceChecks>

export function requirements(db:Database,taskId:string) {
  const row=db.get<{requirements:string}>('SELECT requirements FROM orchestration_requirements WHERE taskId=?',taskId)
  return row ? requirementsSchema.parse(storedJson(row.requirements)) : undefined
}
export const expectation=(acceptance?:string,items?:string[])=>acceptance ?? (items && '逐项核对验收条件与独立证据')

export const criteria=(db:Database, taskId:string)=>
  db.get<{acceptance:string}>('SELECT acceptance FROM orchestration_criteria WHERE taskId=?',taskId)?.acceptance

export function requireReview(db:Database, taskId:string, acceptance?:string,items?:string[]) {
  acceptance=expectation(acceptance,items)
  if (!acceptance) return
  const saved=criteria(db,taskId)
  if (saved && saved!==acceptance) throw new Error('派发不能覆盖原任务的验收标准。')
  if (!saved) db.run('INSERT INTO orchestration_criteria(taskId,acceptance) VALUES(?,?)',taskId,acceptance)
  if (items) {
    const existing=requirements(db,taskId)
    if (existing && hash(existing)!==hash(items)) throw new Error('不能改写原任务的验收条件。')
    if (!existing) db.run('INSERT INTO orchestration_requirements(taskId,requirements) VALUES(?,?)',taskId,JSON.stringify(items))
  }
}

export function decision(db:Database, dispatchId:string) {
  const review=db.get<{verdict:'accept'|'rework';reason:string;version:string|null;createdAt:number}>(
    'SELECT verdict,reason,version,createdAt FROM orchestration_reviews WHERE dispatchId=?',dispatchId)
  if (!review) return
  const evidence=db.get<{checks:string|null}>('SELECT checks FROM orchestration_evidence WHERE dispatchId=?',dispatchId)
  return evidence?.checks ? {...review,checks:evidenceChecks.parse(storedJson(evidence.checks))} : review
}

type Report={taskId:string;report:string}
const fingerprint=(dispatchId:string,version:string|null,record:Report)=>hash([dispatchId,version,record.taskId,record.report])

export function noteRead(ctx:Manager,dispatchId:string,version:string|null,record:Report) {
  active(ctx)
  ctx.ws.db.run(`INSERT INTO orchestration_report_reads(dispatchId,sourceId,rootId,actorId,binding,digest)
    VALUES(?,?,?,?,?,?) ON CONFLICT(dispatchId,sourceId) DO UPDATE SET digest=excluded.digest`,
    dispatchId,ctx.attempt.task.id,ctx.rootId,ctx.actorId,ctx.binding,fingerprint(dispatchId,version,record))
}

// Only an actual read of this report and version counts. A previously
// completed turn may supply it within this request if its identity was verified.
function checkedRead(ctx:Manager,dispatchId:string,digest:string) {
  const read=ctx.ws.db.get<{sourceId:string}>(`SELECT r.sourceId FROM orchestration_report_reads r
    JOIN tasks t ON t.id=r.sourceId AND t.chatId=? AND t.botId=r.actorId
    WHERE r.dispatchId=? AND r.rootId=? AND r.actorId=? AND r.binding=? AND r.digest=?
      AND (t.id=? OR (t.status='done' AND t.verifiedKey<>'')) ORDER BY r.rowid DESC LIMIT 1`,
    ctx.chatId,dispatchId,ctx.rootId,ctx.actorId,ctx.binding,digest,ctx.attempt.task.id)
  if (!read) throw new Error('请先通过 orchestration_worker_read 读取本次派发的最新证据。')
  return read.sourceId
}

function checkCoverage(requested:string[]|undefined,evidence:string[],checks:Checks|undefined) {
  if (!requested && !checks) return
  if (!requested || checks?.length!==requested.length) throw new Error('请为每条验收条件提供对应的证据编号与理由。')
  const used=new Set<string>(),covered=new Set<number>()
  for (const check of checks) {
    const entry=evidence[check.evidenceIndex-1]
    if (!entry || !requested[check.criterion-1] || used.has(normalized(entry)) || covered.has(check.criterion))
      throw new Error('验收条件与证据必须逐项对应，不能缺失或重复。')
    used.add(normalized(entry))
    covered.add(check.criterion)
  }
}

// Never treat a free-text claim or an uncommitted worker return as evidence.
// Rejections remain possible when the workspace or its version has changed.
export function verifiedDelivery(ctx:Manager, dispatchId:string, version?:string, checks?:Checks) {
  const {db}=ctx.ws
  const job=jobFor(db,dispatchId)
  const record=db.required<Report>(`SELECT w.taskId,w.report FROM worker_dispatches w
    JOIN tasks t ON t.id=w.taskId WHERE w.jobId=? AND w.role IN ('work','resume') AND t.status='done'
    AND t.verifiedKey<>'' AND w.report IS NOT NULL ORDER BY w.rowid DESC LIMIT 1`,job.id)
  const report=parseReport(storedJson(record.report))
  if (job.state!=='succeeded' || report.type!=='worker_done' || report.taskId!==job.id ||
      report.dispatchId!==record.taskId || report.outcome!=='succeeded' || !report.evidence?.length ||
      report.verification && report.verification!=='passed') throw new Error('尚无可验收的核实回报。')
  if ((version ?? null)!==job.artifact) throw new Error('请按原派发的交付版本验收。')
  const digest=fingerprint(dispatchId,job.artifact,record)
  const reader=checkedRead(ctx,dispatchId,digest)
  const {taskId}=db.required<{taskId:string}>('SELECT taskId FROM orchestration_dispatches WHERE id=?',dispatchId)
  const requested=requirements(db,taskId)
  if (requested && report.verification!=='passed') throw new Error('逐项验收需要已通过的核验结果。')
  checkCoverage(requested,report.evidence,checks)
  const session=sessionFor(db,job.sessionId)
  workerAccount(ctx.ws,session.accountId,session.binding)
  if (db.get(`SELECT 1 FROM worker_session_jobs newer WHERE newer.nativeSessionId=?
    AND (SELECT rowid FROM worker_jobs WHERE id=newer.id)>(SELECT rowid FROM worker_jobs WHERE id=?)`,session.id,job.id))
    throw new Error('原执行会话已有更新，旧版本不能作为本次验收依据。')
  return {session,reader,digest}
}

export async function verifyDelivery(ctx:Manager, dispatchId:string, version?:string,checks?:Checks) {
  const {session}=verifiedDelivery(ctx,dispatchId,version,checks)
  if (version && await artifactVersion(checkout(session),ctx.attempt.state.controller.signal)!==version)
    throw new Error('交付版本已改变，请重新验证。')
}
