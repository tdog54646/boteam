import { isRecord, storedJson } from '../../shared/guards.mts'
import type { Task } from '../../shared/renderer-models.mts'
import type { Database } from '../database.mts'
import { dependencyInputs } from '../manager/store.mts'
import { specsFor, terminalStates, type Job } from './store.mts'

interface Row extends Job {
  acceptance: string | null
  parentTaskId: string
  batchState: string
  delivery: string | null
  directory: string | null
  provider: string | null
  reviewer: string | null
  current: string | null
}

// A history page needs only the jobs supervised by the loaded turns. Neither
// the native prompts nor the worker execution records are part of this view.
export function attachWorkerProgress(db: Database, tasks: Task[]) {
  if (!tasks.length || !db.get('SELECT 1 FROM worker_batches LIMIT 1')) return
  const rows = db.all<Row>(`SELECT j.*,c.acceptance,b.parentTaskId,b.state AS batchState,t.status AS delivery,
    s.directory,a.provider,r.name AS reviewer,n.status AS current
    FROM worker_batches b JOIN worker_jobs j ON j.batchId=b.id
    LEFT JOIN orchestration_dispatches d ON d.id=j.id LEFT JOIN orchestration_criteria c ON c.taskId=d.taskId
    LEFT JOIN orchestration_sessions link ON link.sessionId=j.sessionId
    JOIN worker_sessions s ON s.id=coalesce(link.originalId,j.sessionId) AND s.chatId=b.chatId
    LEFT JOIN accounts a ON a.id=s.accountId LEFT JOIN bots r ON r.id=j.reviewerId
    LEFT JOIN tasks t ON t.id=b.resumeTaskId LEFT JOIN tasks n ON n.id=j.activeTaskId
    WHERE b.parentTaskId IN (SELECT value FROM json_each(?)) ORDER BY j.rowid`,JSON.stringify(tasks.map(t=>t.id)))
  const byTask = new Map(tasks.map(t=>[t.id,t]))
  const dependencies=Map.groupBy(dependencyInputs(db,rows.map(row=>row.id)),row=>row.consumer)
  for (const [parent,jobs] of Map.groupBy(rows,row=>row.parentTaskId)) {
    const task = byTask.get(parent)
    const first = jobs[0]
    if (!task || !first) continue
    let specs
    try { specs = specsFor(jobs) } catch { continue }
    task.workers = {
      state:first.batchState,delivery:first.delivery ?? undefined,
      jobs:jobs.map(job=>{
        const spec = specs.get(job.key)!
        const data = storedJson(job.directory)
        const dir = isRecord(data) ? data : undefined
        const status = job.current==='approval' || job.current==='queued' ? job.current : job.state
        return {id:job.id,key:job.key,task:spec.task.slice(0,500),mode:spec.mode,acceptance:job.acceptance ?? spec.acceptance,
          status,provider:job.provider || '',reviewer:job.reviewer ?? undefined,depth:job.depth,
          dependsOn:dependencies.get(job.id)?.map(dep=>dep.key) ?? spec.dependsOn,
          reused:!!spec.reuse,version:job.artifact ?? undefined,
          cwd:typeof dir?.cwd==='string' ? dir.cwd : undefined,
          branch:typeof dir?.branch==='string' ? dir.branch : undefined,
          result:terminalStates.has(job.state) && typeof job.result==='string' ? job.result.slice(0,2000) : ''}
      }),
    }
  }
}
