import { z } from 'zod'
import type { EvidenceReader } from './downstream.mts'
import { storedJson } from '../../shared/guards.mts'
import type { Database } from '../database.mts'
import { workerAccount } from '../workers/access.mts'
import { artifactVersion, checkout } from '../workers/directory.mts'
import { parseReport } from '../workers/plan.mts'
import { jobFor, sessionFor, terminalStates, type JobState } from '../workers/store.mts'
import { checkFacts, requiredFacts } from './facts.mts'
import { criteria, evidenceSource, expectation, registerCriteria, type ProofSource } from './criteria.mts'
import { active, body, hash, type Manager } from './context.mts'

export { criteria, evidenceSource, expectation, proofSource, type ProofSource } from './criteria.mts'

const normalized=(text:string)=>text.normalize('NFKC').toLowerCase().trim()
export const requirementsSchema=z.array(body(400)).min(1).max(16)
  .refine(values=>new Set(values.map(normalized)).size===values.length)
const index=z.number().int().min(1).max(16)
export const evidenceChecks=z.array(z.strictObject({criterion:index,evidenceIndex:index,quote:body(600).optional(),reason:body(500)})).min(1).max(16)
export type Checks=z.output<typeof evidenceChecks>

export function requirements(db:Database,taskId:string) {
  const row=db.get<{requirements:string}>('SELECT requirements FROM orchestration_requirements WHERE taskId=?',taskId)
  return row ? requirementsSchema.parse(storedJson(row.requirements)) : undefined
}
export function requireReview(db:Database, taskId:string, acceptance?:string,items?:string[],source?:ProofSource) {
  acceptance=expectation(acceptance,items,source)
  if (!acceptance) return
  registerCriteria(db,taskId,acceptance,source)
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
function checkedRead(ctx:EvidenceReader,dispatchId:string,digest:string) {
  const read=ctx.ws.db.get<{sourceId:string}>(`SELECT r.sourceId FROM orchestration_report_reads r
    JOIN tasks t ON t.id=r.sourceId AND t.chatId=? AND t.botId=r.actorId
    WHERE r.dispatchId=? AND r.rootId=? AND r.actorId=? AND r.binding=? AND r.digest=?
      AND (t.id=? OR (t.status='done' AND t.verifiedKey<>'')) ORDER BY r.rowid DESC LIMIT 1`,
    ctx.chatId,dispatchId,ctx.rootId,ctx.actorId,ctx.binding,digest,ctx.attempt.task.id)
  if (!read) throw new Error('请先通过 orchestration_worker_read 读取本次派发的最新证据。')
  return read.sourceId
}

// A single, purely textual judgment has neither a separate evidence map
// nor an independent fact/version check. It must point to the actual report.
export function citationRequired(db:Database,taskId:string,version:string|null) {
  const source=evidenceSource(db,taskId)
  return (source==='report' || !source && !version) && !!criteria(db,taskId) &&
    !requirements(db,taskId) && !requiredFacts(db,taskId)
}

function checkCoverage(requested:string[]|undefined,evidence:string[],checks:Checks|undefined,cite:boolean) {
  if (cite) {
    if (checks?.length!==1 || checks[0]?.criterion!==1 || !checks[0].quote)
      throw new Error('请在 checks 中以 criterion=1、evidenceIndex、quote 原文摘录及 reason 说明证据如何支持验收。')
    requested=['report']
  }
  if (!requested && !checks) return
  if (!requested || checks?.length!==requested.length) throw new Error('请为每条验收条件提供对应的证据编号与理由。')
  const used=new Set<string>(),covered=new Set<number>()
  for (const check of checks) {
    const entry=evidence[check.evidenceIndex-1]
    if (!entry || !requested[check.criterion-1] || used.has(normalized(entry)) || covered.has(check.criterion))
      throw new Error('验收条件与证据必须逐项对应，不能缺失或重复。')
    if (check.quote && !entry.includes(check.quote)) throw new Error('quote 必须是指定 evidence 的原文摘录。')
    used.add(normalized(entry))
    covered.add(check.criterion)
  }
}

function latestReport(db:Database,dispatchId:string) {
  return db.required<Report>(`SELECT w.taskId,w.report FROM worker_dispatches w
    JOIN tasks t ON t.id=w.taskId WHERE w.jobId=? AND w.role IN ('work','resume') AND t.status='done'
    AND t.verifiedKey<>'' AND w.report IS NOT NULL ORDER BY w.rowid DESC LIMIT 1`,dispatchId)
}

export function reportVerification(db:Database,dispatchId:string) {
  // Missing or malformed legacy evidence cannot turn failure into success.
  try {
    const record=latestReport(db,dispatchId)
    const data=parseReport(storedJson(record.report))
    if (data.type==='worker_done' && data.taskId===dispatchId && data.dispatchId===record.taskId) return data.verification
  } catch { return undefined }
  return undefined
}

// Read-only verification on a later turn. Do not manufacture a new read
// receipt, and do not carry the original reader's write permissions forward.
export function confirmedReport(ctx:EvidenceReader,taskId:string,dispatchId:string) {
  const {db}=ctx.ws
  const job=jobFor(db,dispatchId)
  const read=db.get<{digest:string;checks:string|null;reader:string;sourceId:string;standard:number}>(`SELECT e.*,v.sourceId
    FROM orchestration_evidence e JOIN orchestration_reviews v ON v.dispatchId=e.dispatchId
    JOIN orchestration_report_reads r ON r.sourceId=e.reader AND r.dispatchId=e.dispatchId AND r.digest=e.digest
    JOIN tasks t ON t.id=e.reader AND t.botId=r.actorId AND t.chatId=?
    JOIN tasks a ON a.id=v.sourceId AND a.botId=t.botId AND a.chatId=t.chatId
    WHERE e.dispatchId=? AND v.verdict='accept' AND v.version IS ? AND r.actorId=? AND r.binding=?
      AND (t.id=? OR (t.status='done' AND t.verifiedKey<>''))
      AND (a.id=? OR (a.status='done' AND a.verifiedKey<>''))`,ctx.chatId,dispatchId,job.artifact,
    ctx.actorId,ctx.binding,ctx.attempt.task.id,ctx.attempt.task.id)
  const record=latestReport(db,dispatchId)
  if (!read || read.digest!==fingerprint(dispatchId,job.artifact,record)) throw new Error('验收报告或读取证据已变更。')
  const report=parseReport(storedJson(record.report))
  if (report.type!=='worker_done' || report.outcome!=='succeeded' || report.verification!=='passed' || !report.evidence?.length)
    throw new Error('尚无有效的验收证据。')
  checkCoverage(requirements(db,taskId),report.evidence,read.checks?evidenceChecks.parse(storedJson(read.checks)):undefined,
    read.standard>=2 && citationRequired(db,taskId,job.artifact))
  const source=evidenceSource(db,taskId)
  if (source==='artifact' && !job.artifact) throw new Error('验收版本已遗失。')
  if (source==='independent') {
    const proof=db.required<{reviewDispatchId:string;reader:string;digest:string}>(
      'SELECT * FROM orchestration_independent_checks WHERE dispatchId=?',dispatchId)
    const current=independent(ctx,dispatchId,proof.reviewDispatchId,proof.reader)
    if (proof.digest!==current.digest) throw new Error('独立复核报告已变更。')
    checkFacts(db,taskId,report,current.report)
  } else checkFacts(db,taskId,report)
  return read.digest
}

// For code use the same delivered bytes. For a read-only investigation
// the verifier must be a separate, explicitly attached task in this Run.
function linkedReviews(ctx:EvidenceReader,dispatchId:string) {
  return ctx.ws.db.all<{taskId:string;dispatchId:string;reviewOf:string|null;state:JobState;control:string|null}>(`
    SELECT d.taskId,d.id AS dispatchId,d.control,j.state,json_extract(j.spec,'$.reviewOf') AS reviewOf
    FROM orchestration_dispatches d JOIN worker_jobs j ON j.id=d.id
    JOIN orchestration_tasks t ON t.id=d.taskId JOIN orchestration_runs r ON r.id=t.runId
    JOIN orchestration_tasks subject ON subject.runId=t.runId AND subject.id<>t.id
    JOIN orchestration_dispatches original ON original.taskId=subject.id AND original.rowid<d.rowid
    WHERE original.id=? AND r.actorId=? AND r.chatId=? AND r.binding=?
      AND json_extract(j.spec,'$.mode') IN ('review','verify')
      AND (t.parentId=subject.id OR json_extract(j.spec,'$.reviewOf')=original.id)
      AND NOT EXISTS(SELECT 1 FROM orchestration_dispatches n WHERE n.taskId=d.taskId AND n.rowid>d.rowid)
    ORDER BY d.rowid`,dispatchId,ctx.actorId,ctx.chatId,ctx.binding)
}

type ReviewLink=ReturnType<typeof linkedReviews>[number]
function reviewCandidate(ctx:EvidenceReader,dispatchId:string,link:ReviewLink) {
  const {db}=ctx.ws
  const {dispatchId:reviewDispatchId}=link
  if (link.control!==null || link.state!=='succeeded') throw new Error('尚无可用的独立核验报告。')
  const job=jobFor(db,dispatchId)
  const review=jobFor(db,reviewDispatchId)
  const session=sessionFor(db,review.sessionId)
  const owner=sessionFor(db,job.sessionId)
  workerAccount(ctx.ws,session.accountId,session.binding)
  if (session.writable || owner.id===session.id || owner.source!==session.source || owner.sourceIdentity!==session.sourceIdentity ||
      job.artifact!==review.artifact || job.artifact && link.reviewOf!==job.id)
    throw new Error('独立核验必须是同一交付版本的新只读会话。')
  const record=latestReport(db,reviewDispatchId)
  const report=parseReport(storedJson(record.report))
  if (report.type!=='worker_done' || report.taskId!==reviewDispatchId || report.dispatchId!==record.taskId ||
      report.outcome!=='succeeded' || report.verification!=='passed' || !report.evidence?.length)
    throw new Error('独立核验未通过或缺少证据。')
  const digest=fingerprint(reviewDispatchId,review.artifact,record)
  if (criteria(db,link.taskId)) {
    const accepted=decision(db,reviewDispatchId)
    if (!accepted) throw new Error('请先验收有单独标准的独立复核任务。')
    if (accepted.verdict!=='accept' || accepted.version!==review.artifact ||
        !db.get('SELECT 1 FROM orchestration_evidence WHERE dispatchId=? AND digest=?',reviewDispatchId,digest))
      throw new Error('独立复核已退回或验收依据已变更。')
  }
  return {reviewDispatchId,report,digest}
}

// Recommendations never count as a read, an acceptance or a new dispatch.
export function independentAttempts(ctx:Manager,dispatchId:string) {
  return linkedReviews(ctx,dispatchId).map(link=>{
    const ids={taskId:link.taskId,dispatchId:link.dispatchId}
    if (!link.control && !terminalStates.has(link.state)) return {...ids,state:'waiting'}
    if (!link.control && link.state==='succeeded' && criteria(ctx.ws.db,link.taskId) && !decision(ctx.ws.db,link.dispatchId))
      return {...ids,state:'awaiting_acceptance'}
    try {
      reviewCandidate(ctx,dispatchId,link)
      return {...ids,state:'candidate'}
    } catch {
      return {...ids,state:'unverified'}
    }
  })
}

function independent(ctx:EvidenceReader,dispatchId:string,reviewDispatchId:string,reader?:string) {
  const {db}=ctx.ws
  const link=linkedReviews(ctx,dispatchId).find(r=>r.dispatchId===reviewDispatchId)
  if (!link) throw new Error('请指定同一计划中独立核验本次交付的派发。用 run_check 查看原任务 parentId 和已有复核。')
  const proof=reviewCandidate(ctx,dispatchId,link)
  const {digest}=proof
  if (reader && !db.get(`SELECT 1 FROM orchestration_report_reads r JOIN tasks t ON t.id=r.sourceId
    WHERE r.dispatchId=? AND r.sourceId=? AND r.actorId=? AND r.binding=? AND r.digest=? AND t.chatId=? AND t.botId=r.actorId
      AND (t.id=? OR (t.status='done' AND t.verifiedKey<>''))`,
    reviewDispatchId,reader,ctx.actorId,ctx.binding,digest,ctx.chatId,ctx.attempt.task.id))
    throw new Error('独立复核的读取证据已失效。')
  return {...proof,reader:reader ?? checkedRead(ctx,reviewDispatchId,digest)}
}

// Never treat a free-text claim or an uncommitted worker return as evidence.
// Rejections remain possible when the workspace or its version has changed.
export function verifiedDelivery(ctx:Manager, dispatchId:string, version?:string, checks?:Checks,reviewDispatchId?:string) {
  const {db}=ctx.ws
  const job=jobFor(db,dispatchId)
  const record=latestReport(db,job.id)
  const report=parseReport(storedJson(record.report))
  if (job.state!=='succeeded' || report.type!=='worker_done' || report.taskId!==job.id ||
      report.dispatchId!==record.taskId || report.outcome!=='succeeded' || !report.evidence?.length ||
      report.verification && report.verification!=='passed') throw new Error('尚无可验收的核实回报。')
  if ((version ?? null)!==job.artifact) throw new Error('请按原派发的交付版本验收。')
  const digest=fingerprint(dispatchId,job.artifact,record)
  const reader=checkedRead(ctx,dispatchId,digest)
  const {taskId}=db.required<{taskId:string}>('SELECT taskId FROM orchestration_dispatches WHERE id=?',dispatchId)
  const source=evidenceSource(db,taskId)
  if (source==='artifact' && !job.artifact) throw new Error('必须有实际的交付产物版本。')
  if (source==='independent' && !reviewDispatchId) throw new Error('请先用 run_check 查看独立复核。缺少时在同一 Run 以原 taskId 为 parentId 建立只读核验任务，不要依赖待验收任务。核对两份 worker_read 后传 reviewDispatchId。')
  if (source!=='independent' && reviewDispatchId) throw new Error('请先登记独立复核为本任务的证据来源。')
  const proof=reviewDispatchId ? independent(ctx,dispatchId,reviewDispatchId) : undefined
  const requested=requirements(db,taskId)
  if (report.verification!=='passed') throw new Error('验收需要已通过的核验结果。')
  checkFacts(db,taskId,report,proof?.report)
  checkCoverage(requested,report.evidence,checks,citationRequired(db,taskId,job.artifact))
  const session=sessionFor(db,job.sessionId)
  workerAccount(ctx.ws,session.accountId,session.binding)
  if (db.get(`SELECT 1 FROM worker_session_jobs newer WHERE newer.nativeSessionId=?
    AND (SELECT rowid FROM worker_jobs WHERE id=newer.id)>(SELECT rowid FROM worker_jobs WHERE id=?)`,session.id,job.id))
    throw new Error('原执行会话已有更新，旧版本不能作为本次验收依据。')
  return {session,reader,digest,proof}
}

export async function verifyDelivery(ctx:Manager, dispatchId:string, version?:string,checks?:Checks,reviewDispatchId?:string) {
  const {session}=verifiedDelivery(ctx,dispatchId,version,checks,reviewDispatchId)
  if (version && await artifactVersion(checkout(session),ctx.attempt.state.controller.signal)!==version)
    throw new Error('交付版本已改变，请重新验证。')
}
