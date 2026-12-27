import { storedJson } from '../../shared/guards.mts'
import type { Database } from '../database.mts'
import { workerAccount } from '../workers/access.mts'
import { artifactVersion, checkout } from '../workers/directory.mts'
import { parseReport } from '../workers/plan.mts'
import { jobFor, sessionFor } from '../workers/store.mts'
import type { Manager } from './context.mts'

export const criteria=(db:Database, taskId:string)=>
  db.get<{acceptance:string}>('SELECT acceptance FROM orchestration_criteria WHERE taskId=?',taskId)?.acceptance

export function requireReview(db:Database, taskId:string, acceptance?:string) {
  if (!acceptance) return
  const saved=criteria(db,taskId)
  if (saved && saved!==acceptance) throw new Error('派发不能覆盖原任务的验收标准。')
  if (!saved) db.run('INSERT INTO orchestration_criteria(taskId,acceptance) VALUES(?,?)',taskId,acceptance)
}

export function decision(db:Database, dispatchId:string) {
  return db.get<{verdict:'accept'|'rework';reason:string;version:string|null;createdAt:number}>(
    'SELECT verdict,reason,version,createdAt FROM orchestration_reviews WHERE dispatchId=?',dispatchId)
}

// Never treat a free-text claim or an uncommitted worker return as evidence.
// Rejections remain possible when the workspace or its version has changed.
export function verifiedDelivery(ctx:Manager, dispatchId:string, version?:string) {
  const {db}=ctx.ws
  const job=jobFor(db,dispatchId)
  const record=db.required<{taskId:string;report:string}>(`SELECT w.taskId,w.report FROM worker_dispatches w
    JOIN tasks t ON t.id=w.taskId WHERE w.jobId=? AND w.role IN ('work','resume') AND t.status='done'
    AND t.verifiedKey<>'' AND w.report IS NOT NULL ORDER BY w.rowid DESC LIMIT 1`,job.id)
  const report=parseReport(storedJson(record.report))
  if (job.state!=='succeeded' || report.type!=='worker_done' || report.taskId!==job.id ||
      report.dispatchId!==record.taskId || report.outcome!=='succeeded' || !report.evidence?.length ||
      report.verification && report.verification!=='passed') throw new Error('尚无可验收的核实回报。')
  if ((version ?? null)!==job.artifact) throw new Error('请按原派发的交付版本验收。')
  const session=sessionFor(db,job.sessionId)
  workerAccount(ctx.ws,session.accountId,session.binding)
  if (db.get(`SELECT 1 FROM worker_session_jobs newer WHERE newer.nativeSessionId=?
    AND (SELECT rowid FROM worker_jobs WHERE id=newer.id)>(SELECT rowid FROM worker_jobs WHERE id=?)`,session.id,job.id))
    throw new Error('原执行会话已有更新，旧版本不能作为本次验收依据。')
  return session
}

export async function verifyDelivery(ctx:Manager, dispatchId:string, version?:string) {
  const session=verifiedDelivery(ctx,dispatchId,version)
  if (version && await artifactVersion(checkout(session),ctx.attempt.state.controller.signal)!==version)
    throw new Error('交付版本已改变，请重新验证。')
}
