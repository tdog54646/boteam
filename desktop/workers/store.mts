import type { Database } from '../database.mts'
import type { BotItems } from '../bot-items.mts'
import type { PullRequestState, WorkspaceHead } from '../github-pr-state.mts'
import type { ComposerSettings } from '../composer.mts'
import type { AccountOperations, ActorDirectory, TaskControl, WorkspaceResources } from '../workspace-resources.mts'
import type { WorkerStep } from './plan.mts'
import { parsePlan } from './plan.mts'
import { storedJson } from '../../shared/guards.mts'

export type WorkerContext = Pick<WorkspaceResources,'db'|'root'|'adapters'|'lifetime'|'notify'|'closed'|'threadEdits'|'taskRuns'> &
  Pick<ActorDirectory,'chatBot'> & AccountOperations & Pick<TaskControl,'event'|'interruptTask'|'queueTask'> & {
    botProfiles: {specialty(id:string):string|null;items:BotItems}
    botServices: {config(id:string):{active:boolean};nativeConnectors:{
      pullRequest(botId:string,revision:string,ref:string,signal:AbortSignal):Promise<PullRequestState>
      workerPr(botId:string,revision:string,local:WorkspaceHead,signal:AbortSignal):Promise<string>
    }}
    running: ReadonlyMap<string,unknown>
    workers: {scheduleDeadline(): void; advance(id?:string): void; sessionSignal(id:string): AbortSignal; release(id:string): void}
    composer: Pick<ComposerSettings,'read'>
    accounts: {updating: ReadonlySet<string>}
  }

// A collaboration root is the Run. One batch is a single supervisor decision.
// Every job has a stable logical ID. Every native attempt has its own taskId.
export interface Batch {
  id: string
  rootId: string
  parentTaskId: string
  coordinatorId: string
  parentJobId: string | null
  resumeTaskId: string | null
  chatId: string
  actorId: string
  threadId: string
  binding: string
  cwd: string
  identity: string
  request: string
  state: 'waiting'|'active'|'returning'|'closed'|'cancelled'
  deadline: number
}
export type JobState = 'pending'|'running'|'waiting'|'resuming'|'asking'|'answering'|'succeeded'|'failed'|'blocked'|'cancelled'
export interface Job {
  id: string
  rootId: string
  batchId: string
  sessionId: string
  key: string
  spec: string
  reviewerId: string | null
  depth: number
  state: JobState
  activeTaskId: string | null
  result: string
  artifact: string | null
  questions: number
  retries: number
}
export interface WorkerSession {
  id: string
  chatId: string
  ownerId: string
  source: string
  sourceIdentity: string
  binding: string
  accountId: string
  settings: string
  writable: number
  directory: string | null
  threadId: string | null
}
export interface Dispatch {
  taskId: string
  batchId: string
  jobId: string | null
  role: 'work'|'resume'|'answer'|'progress'|'summary'
  report: string | null
  prompt: string
  deadline: number
}

export function initWorkerTables(db: Database) {
  db.db.exec(`CREATE TABLE IF NOT EXISTS worker_batches(
    id TEXT PRIMARY KEY, rootId TEXT NOT NULL REFERENCES collaboration_roots(id) ON DELETE CASCADE,
    parentTaskId TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
    coordinatorId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    parentJobId TEXT, resumeTaskId TEXT UNIQUE REFERENCES tasks(id) ON DELETE SET NULL,
    chatId TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    actorId TEXT NOT NULL, threadId TEXT NOT NULL, binding TEXT NOT NULL, cwd TEXT NOT NULL,
    identity TEXT NOT NULL, request TEXT NOT NULL, state TEXT NOT NULL, deadline INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS worker_batches_root ON worker_batches(rootId,state);
  CREATE INDEX IF NOT EXISTS worker_batches_active ON worker_batches(state,deadline);
  CREATE TABLE IF NOT EXISTS worker_sessions(
    id TEXT PRIMARY KEY, chatId TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    ownerId TEXT NOT NULL, source TEXT NOT NULL, sourceIdentity TEXT NOT NULL,
    accountId TEXT NOT NULL, binding TEXT NOT NULL, settings TEXT NOT NULL, writable INTEGER NOT NULL,
    directory TEXT, threadId TEXT
  );
  CREATE TABLE IF NOT EXISTS worker_allocations(
    sessionId TEXT PRIMARY KEY REFERENCES worker_sessions(id) ON DELETE CASCADE, base TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS worker_session_owner ON worker_sessions(chatId,ownerId);
  CREATE TABLE IF NOT EXISTS worker_jobs(
    id TEXT PRIMARY KEY, rootId TEXT NOT NULL REFERENCES collaboration_roots(id) ON DELETE CASCADE,
    batchId TEXT NOT NULL REFERENCES worker_batches(id) ON DELETE CASCADE,
    sessionId TEXT NOT NULL REFERENCES worker_sessions(id), key TEXT NOT NULL, spec TEXT NOT NULL,
    reviewerId TEXT, depth INTEGER NOT NULL CHECK(depth BETWEEN 1 AND 4), state TEXT NOT NULL,
    activeTaskId TEXT REFERENCES tasks(id) ON DELETE SET NULL, result TEXT NOT NULL DEFAULT '',
    artifact TEXT, questions INTEGER NOT NULL DEFAULT 0, retries INTEGER NOT NULL DEFAULT 0,
    UNIQUE(batchId,key), UNIQUE(rootId,sessionId), UNIQUE(rootId,reviewerId)
  );
  CREATE INDEX IF NOT EXISTS worker_jobs_session ON worker_jobs(sessionId,state);
  CREATE INDEX IF NOT EXISTS worker_jobs_root ON worker_jobs(rootId,state);
  CREATE TABLE IF NOT EXISTS worker_dispatches(
    taskId TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    batchId TEXT NOT NULL REFERENCES worker_batches(id) ON DELETE CASCADE,
    jobId TEXT REFERENCES worker_jobs(id) ON DELETE CASCADE,
    role TEXT NOT NULL, prompt TEXT NOT NULL, report TEXT, deadline INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS worker_dispatches_batch ON worker_dispatches(batchId);
  CREATE INDEX IF NOT EXISTS worker_dispatches_job ON worker_dispatches(jobId);
  CREATE TABLE IF NOT EXISTS worker_events(
    id INTEGER PRIMARY KEY, taskId TEXT NOT NULL REFERENCES worker_dispatches(taskId) ON DELETE CASCADE,
    kind TEXT NOT NULL, detail TEXT NOT NULL, createdAt INTEGER NOT NULL
  );`)
  if (!db.all<{name:string}>('PRAGMA table_info(worker_sessions)').some(row=>row.name==='threadId'))
    db.db.exec('ALTER TABLE worker_sessions ADD COLUMN threadId TEXT')
}

export const terminalStates: ReadonlySet<JobState> = new Set(['succeeded','failed','blocked','cancelled'])
export function batchFor(db: Database, id: string) {
  return db.required<Batch>('SELECT * FROM worker_batches WHERE id=?',id)
}
export function jobFor(db: Database, id: string | null) {
  return db.required<Job>('SELECT * FROM worker_jobs WHERE id=?',id)
}
export function sessionFor(db: Database, id: string) {
  return db.required<WorkerSession>(`SELECT * FROM worker_sessions
    WHERE id=coalesce((SELECT originalId FROM orchestration_sessions WHERE sessionId=?),?)`,id,id)
}
export function dispatchFor(db: Database, id: string) {
  return db.get<Dispatch>('SELECT * FROM worker_dispatches WHERE taskId=?',id)
}
export function jobsFor(db: Database, batch: string) {
  return db.all<Job>('SELECT * FROM worker_jobs WHERE batchId=? ORDER BY rowid',batch)
}
export function checkedJobs(db: Database, batch: Batch) {
  const jobs = jobsFor(db,batch.id)
  if (batch.request!=='['+jobs.map(j=>j.spec).join(',')+']' || jobs.some(j=>j.rootId!==batch.rootId))
    throw new Error('Worker 计划与最初登记的步骤不匹配。')
  return jobs
}
export function specsFor(jobs: Job[]): Map<string,WorkerStep> {
  const steps = parsePlan({steps:jobs.map(j=>storedJson(j.spec))})
  if (steps.some((s,i)=>s.key!==jobs[i]?.key || (s.reviewerId ?? null)!==jobs[i]?.reviewerId))
    throw new Error('Worker 任务与原计划不匹配。')
  return new Map(steps.map(s=>[s.key,s]))
}
export function workerEvent(db: Database, id: string, kind: string, detail: string) {
  db.run('INSERT INTO worker_events(taskId,kind,detail,createdAt) VALUES(?,?,?,?)',id,kind,detail.slice(0,1200),Date.now())
}
