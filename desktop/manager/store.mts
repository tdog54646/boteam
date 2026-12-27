import type { Database } from '../database.mts'

// These tables only describe v1 orchestration. Legacy batches retain their
// original scheduler. In particular, creating a Task cannot enqueue a turn.
export function initManagerTables(db: Database) {
  db.db.exec(`CREATE TABLE IF NOT EXISTS orchestration_runs(
    id TEXT PRIMARY KEY, rootId TEXT NOT NULL REFERENCES collaboration_roots(id) ON DELETE CASCADE,
    chatId TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE, actorId TEXT NOT NULL, binding TEXT NOT NULL,
    objective TEXT NOT NULL, current INTEGER NOT NULL DEFAULT 1, createdAt INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS orchestration_binding ON orchestration_runs(rootId,chatId,actorId) WHERE current=1;
  CREATE INDEX IF NOT EXISTS orchestration_owner ON orchestration_runs(chatId,actorId,binding);
  CREATE TABLE IF NOT EXISTS orchestration_tasks(
    id TEXT PRIMARY KEY, runId TEXT NOT NULL REFERENCES orchestration_runs(id) ON DELETE CASCADE,
    parentId TEXT REFERENCES orchestration_tasks(id) ON DELETE CASCADE, title TEXT NOT NULL, spec TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending', result TEXT NOT NULL DEFAULT '', createdAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS orchestration_run_tasks ON orchestration_tasks(runId);
  CREATE TABLE IF NOT EXISTS orchestration_dependencies(
    taskId TEXT NOT NULL REFERENCES orchestration_tasks(id) ON DELETE CASCADE,
    dependencyId TEXT NOT NULL REFERENCES orchestration_tasks(id) ON DELETE CASCADE,
    PRIMARY KEY(taskId,dependencyId), CHECK(taskId<>dependencyId)
  );
  CREATE TABLE IF NOT EXISTS orchestration_gates(
    id TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES orchestration_tasks(id) ON DELETE CASCADE,
    question TEXT NOT NULL, options TEXT NOT NULL, requiresUser INTEGER NOT NULL,
    decision TEXT, evidence TEXT, resolvedBy TEXT, resolvedAt INTEGER
  );
  CREATE INDEX IF NOT EXISTS orchestration_task_gates ON orchestration_gates(taskId);
  CREATE TABLE IF NOT EXISTS orchestration_dispatches(
    id TEXT PRIMARY KEY REFERENCES worker_jobs(id) ON DELETE CASCADE,
    taskId TEXT NOT NULL REFERENCES orchestration_tasks(id) ON DELETE CASCADE,
    priorId TEXT, questionId TEXT, worktree TEXT NOT NULL, writeApproved INTEGER NOT NULL DEFAULT 0,
    control TEXT, createdAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS orchestration_attempts ON orchestration_dispatches(taskId);
  CREATE TABLE IF NOT EXISTS orchestration_messages(
    id TEXT PRIMARY KEY, rootId TEXT NOT NULL REFERENCES collaboration_roots(id) ON DELETE CASCADE,
    runId TEXT REFERENCES orchestration_runs(id) ON DELETE CASCADE, dispatchId TEXT REFERENCES worker_jobs(id) ON DELETE CASCADE,
    sourceId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, targetId TEXT REFERENCES tasks(id) ON DELETE SET NULL,
    sender TEXT NOT NULL, recipient TEXT NOT NULL, targetBinding TEXT, type TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL,
    replyTo TEXT UNIQUE REFERENCES orchestration_messages(id) ON DELETE CASCADE, consumedBy TEXT,
    createdAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS orchestration_mailbox ON orchestration_messages(rootId,recipient,consumedBy);
  CREATE INDEX IF NOT EXISTS orchestration_deliveries ON orchestration_messages(targetId);
  CREATE TABLE IF NOT EXISTS orchestration_requests(
    rootId TEXT NOT NULL REFERENCES collaboration_roots(id) ON DELETE CASCADE,
    sourceId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, actorId TEXT NOT NULL, chatId TEXT NOT NULL,
    binding TEXT NOT NULL, requestId TEXT NOT NULL, operation TEXT NOT NULL, digest TEXT NOT NULL,
    receipt TEXT NOT NULL, createdAt INTEGER NOT NULL, PRIMARY KEY(rootId,actorId,requestId)
  );
  CREATE TABLE IF NOT EXISTS orchestration_notes(
    taskId TEXT NOT NULL REFERENCES orchestration_tasks(id) ON DELETE CASCADE,
    sourceId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, note TEXT NOT NULL, createdAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS orchestration_task_notes ON orchestration_notes(taskId);
  CREATE TABLE IF NOT EXISTS orchestration_sessions(
    sessionId TEXT PRIMARY KEY REFERENCES worker_sessions(id) ON DELETE CASCADE,
    originalId TEXT NOT NULL REFERENCES worker_sessions(id) ON DELETE CASCADE, CHECK(sessionId<>originalId)
  );
  CREATE VIEW IF NOT EXISTS worker_session_jobs AS SELECT j.*,coalesce(l.originalId,j.sessionId) AS nativeSessionId
    FROM worker_jobs j LEFT JOIN orchestration_sessions l ON l.sessionId=j.sessionId;`)
}

export interface Run {
  id: string
  rootId: string
  chatId: string
  actorId: string
  binding: string
  objective: string
  current: number
  createdAt: number
}
export interface Task {
  id: string
  runId: string
  title: string
  spec: string
  parentId: string | null
  state: 'pending'|'blocked'|'failed'|'succeeded'|'cancelled'
  result: string
  createdAt: number
}
export interface Gate {
  id: string
  taskId: string
  question: string
  options: string
  requiresUser: number
  decision: string | null
  evidence: string | null
  resolvedBy: string | null
  resolvedAt: number | null
}
export interface OrchestrationDispatch {
  id: string
  taskId: string
  priorId: string | null
  questionId: string | null
  worktree: string
  writeApproved: number
  control: 'stopping'|'stopped'|'abandoned'|'released'|null
  createdAt: number
}
export interface Mail {
  id: string
  rootId: string
  runId: string | null
  dispatchId: string | null
  sender: string
  recipient: string
  type: string
  subject: string
  body: string
  sourceId: string
  targetId: string | null
  replyTo: string | null
  consumedBy: string | null
  createdAt: number
}

export const dispatchRecord = (db: Database, id: string) =>
  db.get<OrchestrationDispatch>('SELECT * FROM orchestration_dispatches WHERE id=?',id)

export function questionFor(db: Database, id: string) {
  return db.get<Mail>(`SELECT m.* FROM orchestration_messages m WHERE m.type='question' AND (m.targetId=?
    OR m.id=(SELECT d.questionId FROM worker_batches b JOIN worker_jobs j ON j.batchId=b.id
      JOIN orchestration_dispatches d ON d.id=j.id WHERE b.resumeTaskId=? AND d.questionId IS NOT NULL LIMIT 1))`,id,id)
}
