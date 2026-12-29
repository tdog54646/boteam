import type { Database } from '../database.mts'
import { reportSeal } from './transfer.mts'

// These tables only describe v1 orchestration. Legacy batches retain their
// original scheduler. In particular, creating a Task cannot enqueue a turn.
function watchTables(db:Database) {
  const columns=db.all('PRAGMA table_info(orchestration_pr_watches)')
  const upgrade=columns.length>0 && !columns.some(c=>c.name==='watchId')
  const create=`
  CREATE TABLE IF NOT EXISTS orchestration_pr_watches(
    watchId TEXT PRIMARY KEY, batchId TEXT NOT NULL REFERENCES worker_batches(id) ON DELETE CASCADE,
    itemId TEXT NOT NULL REFERENCES bot_items(id) ON DELETE CASCADE,
    dispatchId TEXT REFERENCES orchestration_dispatches(id) ON DELETE CASCADE,
    pr TEXT NOT NULL, revision TEXT NOT NULL, snapshot TEXT NOT NULL, itemVersion INTEGER NOT NULL,
    expiresAt INTEGER NOT NULL, nextCheck INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0,
    event TEXT, createdAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS orchestration_pr_due ON orchestration_pr_watches(nextCheck) WHERE event IS NULL;
  CREATE INDEX IF NOT EXISTS orchestration_pr_work ON orchestration_pr_watches(itemId,pr);
  CREATE INDEX IF NOT EXISTS orchestration_pr_batches ON orchestration_pr_watches(batchId,event);`
  if (!upgrade) {db.db.exec(create);return}
  // P6 used the batch key as its public watch ID. Preserve those IDs,
  // observations, deadlines and insertion order through an atomic rebuild.
  db.transaction(()=>{
    db.db.exec(`ALTER TABLE orchestration_pr_watches RENAME TO old_pr_watches;
      DROP INDEX IF EXISTS orchestration_pr_due;
      DROP INDEX IF EXISTS orchestration_pr_work;`)
    db.db.exec(create)
    db.db.exec(`INSERT INTO orchestration_pr_watches(watchId,batchId,itemId,dispatchId,pr,revision,snapshot,itemVersion,
      expiresAt,nextCheck,failures,event,createdAt)
      SELECT batchId,batchId,itemId,dispatchId,pr,revision,snapshot,itemVersion,expiresAt,nextCheck,failures,event,createdAt
      FROM old_pr_watches ORDER BY rowid;
      DROP TABLE old_pr_watches;`)
  })
}

export function initManagerTables(db: Database) {
  watchTables(db)
  db.db.exec(`CREATE TABLE IF NOT EXISTS orchestration_runs(
    id TEXT PRIMARY KEY, rootId TEXT NOT NULL REFERENCES collaboration_roots(id) ON DELETE CASCADE,
    chatId TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE, actorId TEXT NOT NULL, binding TEXT NOT NULL,
    objective TEXT NOT NULL, current INTEGER NOT NULL DEFAULT 1, createdAt INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS orchestration_binding ON orchestration_runs(rootId,chatId,actorId) WHERE current=1;
  CREATE INDEX IF NOT EXISTS orchestration_owner ON orchestration_runs(chatId,actorId,binding);
  CREATE TABLE IF NOT EXISTS orchestration_run_items(
    runId TEXT PRIMARY KEY REFERENCES orchestration_runs(id) ON DELETE CASCADE,
    itemId TEXT NOT NULL REFERENCES bot_items(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS orchestration_item_runs ON orchestration_run_items(itemId);
  CREATE TABLE IF NOT EXISTS orchestration_coordination(
    runId TEXT PRIMARY KEY REFERENCES orchestration_runs(id) ON DELETE CASCADE,
    rootId TEXT NOT NULL REFERENCES collaboration_roots(id) ON DELETE CASCADE,
    sourceId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    steps TEXT NOT NULL, paused TEXT
  );
  CREATE TABLE IF NOT EXISTS orchestration_followups(
    batchId TEXT PRIMARY KEY REFERENCES worker_batches(id) ON DELETE CASCADE,
    rootId TEXT NOT NULL REFERENCES collaboration_roots(id) ON DELETE CASCADE,
    kind TEXT NOT NULL, eventKey TEXT NOT NULL, detail TEXT NOT NULL,
    UNIQUE(rootId,kind,eventKey)
  );
  CREATE TABLE IF NOT EXISTS orchestration_run_scopes(
    runId TEXT NOT NULL REFERENCES orchestration_runs(id) ON DELETE CASCADE,
    rootId TEXT NOT NULL REFERENCES collaboration_roots(id) ON DELETE CASCADE,
    projectKey TEXT NOT NULL, PRIMARY KEY(runId,rootId)
  );
  CREATE TABLE IF NOT EXISTS orchestration_tasks(
    id TEXT PRIMARY KEY, runId TEXT NOT NULL REFERENCES orchestration_runs(id) ON DELETE CASCADE,
    parentId TEXT REFERENCES orchestration_tasks(id) ON DELETE CASCADE, title TEXT NOT NULL, spec TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending', result TEXT NOT NULL DEFAULT '', createdAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS orchestration_run_tasks ON orchestration_tasks(runId);
  CREATE TABLE IF NOT EXISTS orchestration_task_work(
    taskId TEXT PRIMARY KEY REFERENCES orchestration_tasks(id) ON DELETE CASCADE, ref TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS orchestration_dependencies(
    taskId TEXT NOT NULL REFERENCES orchestration_tasks(id) ON DELETE CASCADE,
    dependencyId TEXT NOT NULL REFERENCES orchestration_tasks(id) ON DELETE CASCADE,
    PRIMARY KEY(taskId,dependencyId), CHECK(taskId<>dependencyId)
  );
  CREATE TABLE IF NOT EXISTS orchestration_conditions(
    taskId TEXT PRIMARY KEY REFERENCES orchestration_tasks(id) ON DELETE CASCADE,
    conditions TEXT NOT NULL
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
  CREATE INDEX IF NOT EXISTS orchestration_prior ON orchestration_dispatches(priorId);
  CREATE TABLE IF NOT EXISTS orchestration_pr_milestones(
    watchId TEXT PRIMARY KEY REFERENCES orchestration_pr_watches(watchId) ON DELETE CASCADE,
    head TEXT NOT NULL,checkedAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS orchestration_pr_resumptions(
    priorId TEXT PRIMARY KEY REFERENCES orchestration_pr_watches(watchId) ON DELETE CASCADE,
    watchId TEXT UNIQUE NOT NULL REFERENCES orchestration_pr_watches(watchId) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS orchestration_pr_repairs(
    watchId TEXT PRIMARY KEY REFERENCES orchestration_pr_watches(watchId) ON DELETE CASCADE,
    dispatchId TEXT NOT NULL REFERENCES orchestration_dispatches(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS orchestration_report_heads(
    dispatchId TEXT PRIMARY KEY REFERENCES orchestration_dispatches(id) ON DELETE CASCADE,
    attemptId TEXT UNIQUE NOT NULL REFERENCES worker_dispatches(taskId) ON DELETE CASCADE,
    repository TEXT NOT NULL, branch TEXT NOT NULL, head TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS orchestration_worker_prs(
    dispatchId TEXT PRIMARY KEY REFERENCES orchestration_dispatches(id) ON DELETE CASCADE,
    pr TEXT NOT NULL, repository TEXT NOT NULL, branch TEXT NOT NULL, head TEXT NOT NULL, version TEXT
  );
  CREATE TABLE IF NOT EXISTS orchestration_folders(
    dispatchId TEXT PRIMARY KEY REFERENCES orchestration_dispatches(id) ON DELETE CASCADE,
    projectId TEXT NOT NULL, primaryPath TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS orchestration_criteria(
    taskId TEXT PRIMARY KEY REFERENCES orchestration_tasks(id) ON DELETE CASCADE,
    acceptance TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS orchestration_fact_requirements(
    taskId TEXT PRIMARY KEY REFERENCES orchestration_tasks(id) ON DELETE CASCADE,
    facts TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS orchestration_requirements(
    taskId TEXT PRIMARY KEY REFERENCES orchestration_criteria(taskId) ON DELETE CASCADE,
    requirements TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS orchestration_proof_sources(
    taskId TEXT PRIMARY KEY REFERENCES orchestration_criteria(taskId) ON DELETE CASCADE,
    source TEXT NOT NULL CHECK(source IN ('report','artifact','github','independent'))
  );
  CREATE TABLE IF NOT EXISTS orchestration_report_reads(
    dispatchId TEXT NOT NULL REFERENCES orchestration_dispatches(id) ON DELETE CASCADE,
    sourceId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    rootId TEXT NOT NULL REFERENCES collaboration_roots(id) ON DELETE CASCADE,
    actorId TEXT NOT NULL, binding TEXT NOT NULL, digest TEXT NOT NULL,
    PRIMARY KEY(dispatchId,sourceId)
  );
  CREATE TABLE IF NOT EXISTS orchestration_reviews(
    dispatchId TEXT PRIMARY KEY REFERENCES orchestration_dispatches(id) ON DELETE CASCADE,
    sourceId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    verdict TEXT NOT NULL CHECK(verdict IN ('accept','rework')), reason TEXT NOT NULL,
    version TEXT, createdAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS orchestration_evidence(
    dispatchId TEXT PRIMARY KEY REFERENCES orchestration_reviews(dispatchId) ON DELETE CASCADE,
    reader TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, digest TEXT NOT NULL, checks TEXT, standard INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS orchestration_independent_checks(
    dispatchId TEXT PRIMARY KEY REFERENCES orchestration_reviews(dispatchId) ON DELETE CASCADE,
    reviewDispatchId TEXT NOT NULL REFERENCES orchestration_dispatches(id) ON DELETE CASCADE,
    reader TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, digest TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS orchestration_dispatch_sources(
    dispatchId TEXT PRIMARY KEY REFERENCES orchestration_dispatches(id) ON DELETE CASCADE,
    sourceId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS orchestration_handoff_results(
    taskId TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS orchestration_messages(
    id TEXT PRIMARY KEY, rootId TEXT NOT NULL REFERENCES collaboration_roots(id) ON DELETE CASCADE,
    runId TEXT REFERENCES orchestration_runs(id) ON DELETE CASCADE, dispatchId TEXT REFERENCES worker_jobs(id) ON DELETE CASCADE,
    sourceId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, targetId TEXT REFERENCES tasks(id) ON DELETE SET NULL,
    sender TEXT NOT NULL, recipient TEXT NOT NULL, targetBinding TEXT, type TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL,
    replyTo TEXT UNIQUE REFERENCES orchestration_messages(id) ON DELETE CASCADE, consumedBy TEXT,
    createdAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS orchestration_mailbox ON orchestration_messages(rootId,recipient,consumedBy);
  CREATE INDEX IF NOT EXISTS orchestration_sender ON orchestration_messages(sourceId,type);
  CREATE INDEX IF NOT EXISTS orchestration_deliveries ON orchestration_messages(targetId);
  CREATE TABLE IF NOT EXISTS orchestration_item_projects(
    itemId TEXT PRIMARY KEY REFERENCES bot_items(id) ON DELETE CASCADE,
    projectKey TEXT NOT NULL,sourceId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS orchestration_item_project ON orchestration_item_projects(projectKey);
  CREATE TABLE IF NOT EXISTS orchestration_continuity(
    rootId TEXT PRIMARY KEY REFERENCES collaboration_roots(id) ON DELETE CASCADE,
    sourceId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,actorId TEXT NOT NULL,
    chatId TEXT NOT NULL,binding TEXT NOT NULL,projectKey TEXT NOT NULL,snapshot TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS orchestration_focus(
    rootId TEXT NOT NULL REFERENCES collaboration_roots(id) ON DELETE CASCADE,
    actorId TEXT NOT NULL,chatId TEXT NOT NULL,binding TEXT NOT NULL,
    itemId TEXT NOT NULL DEFAULT '',runId TEXT NOT NULL DEFAULT '',
    sourceId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    PRIMARY KEY(rootId,actorId,chatId,binding,itemId,runId)
  );
  CREATE INDEX IF NOT EXISTS orchestration_focus_item ON orchestration_focus(itemId,actorId,chatId) WHERE itemId<>'';
  CREATE TABLE IF NOT EXISTS orchestration_verdicts(
    itemId TEXT PRIMARY KEY REFERENCES bot_items(id) ON DELETE CASCADE,
    evidenceVersion TEXT NOT NULL,checkedAt INTEGER NOT NULL,blocker TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS orchestration_pr_rechecks(
    watchId TEXT PRIMARY KEY REFERENCES orchestration_pr_watches(watchId) ON DELETE CASCADE,
    observation TEXT NOT NULL,event TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS orchestration_pr_verdicts(
    itemId TEXT NOT NULL REFERENCES orchestration_verdicts(itemId) ON DELETE CASCADE,
    pr TEXT NOT NULL,event TEXT NOT NULL,PRIMARY KEY(itemId,pr)
  );
  CREATE TABLE IF NOT EXISTS orchestration_item_pr_hints(
    rootId TEXT NOT NULL REFERENCES collaboration_roots(id) ON DELETE CASCADE,
    itemId TEXT NOT NULL REFERENCES bot_items(id) ON DELETE CASCADE,
    pr TEXT NOT NULL, PRIMARY KEY(itemId,rootId,pr)
  );
  CREATE INDEX IF NOT EXISTS orchestration_request_pr ON orchestration_item_pr_hints(rootId,pr);
  CREATE TABLE IF NOT EXISTS orchestration_pr_hints(
    dispatchId TEXT NOT NULL REFERENCES orchestration_dispatches(id) ON DELETE CASCADE,
    pr TEXT NOT NULL,origin TEXT NOT NULL,PRIMARY KEY(dispatchId,pr,origin)
  );
  CREATE TABLE IF NOT EXISTS orchestration_pr_decisions(
    dispatchId TEXT REFERENCES orchestration_dispatches(id) ON DELETE CASCADE,
    itemId TEXT REFERENCES bot_items(id) ON DELETE CASCADE,pr TEXT NOT NULL,purpose TEXT NOT NULL,resolvedPr TEXT,
    sourceId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,reason TEXT NOT NULL,createdAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS orchestration_decision_subject ON orchestration_pr_decisions(pr,itemId,dispatchId);
  CREATE TABLE IF NOT EXISTS orchestration_handoffs(
    goalId TEXT NOT NULL, messageId TEXT UNIQUE REFERENCES orchestration_messages(id) ON DELETE SET NULL,
    sourceItem TEXT NOT NULL REFERENCES bot_items(id) ON DELETE CASCADE,
    recipientItem TEXT UNIQUE REFERENCES bot_items(id) ON DELETE SET NULL,
    binding TEXT NOT NULL, accepted INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL,
    requireReport INTEGER NOT NULL DEFAULT 0 CHECK(requireReport IN (0,1))
  );
  CREATE INDEX IF NOT EXISTS orchestration_handoff_origin ON orchestration_handoffs(sourceItem);
  CREATE INDEX IF NOT EXISTS orchestration_handoff_goal ON orchestration_handoffs(goalId);
  CREATE TABLE IF NOT EXISTS orchestration_withdrawn_turns(
    taskId TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS orchestration_handoff_contracts(
    messageId TEXT PRIMARY KEY REFERENCES orchestration_messages(id) ON DELETE CASCADE, criteria TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS orchestration_handoff_signoffs(
    sourceItem TEXT PRIMARY KEY REFERENCES bot_items(id) ON DELETE CASCADE, evidenceVersion TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS orchestration_handoff_reports(
    messageId TEXT NOT NULL REFERENCES orchestration_messages(id) ON DELETE CASCADE,
    sourceId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, version INTEGER NOT NULL,
    evidenceVersion TEXT NOT NULL, conclusion TEXT NOT NULL, createdAt INTEGER NOT NULL, seal TEXT,
    PRIMARY KEY(messageId,version)
  );
  CREATE TABLE IF NOT EXISTS orchestration_artifacts(
    messageId TEXT PRIMARY KEY REFERENCES orchestration_messages(id) ON DELETE CASCADE,
    dispatchId TEXT NOT NULL REFERENCES worker_jobs(id) ON DELETE CASCADE,
    version TEXT NOT NULL, origin TEXT NOT NULL
  );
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
  CREATE TABLE IF NOT EXISTS orchestration_wakes(
    batchId TEXT NOT NULL REFERENCES worker_batches(id) ON DELETE CASCADE,
    eventId TEXT NOT NULL, taskId TEXT NOT NULL REFERENCES worker_dispatches(taskId) ON DELETE CASCADE,
    PRIMARY KEY(batchId,eventId)
  );
  CREATE INDEX IF NOT EXISTS orchestration_wake_turn ON orchestration_wakes(taskId);
  CREATE TABLE IF NOT EXISTS orchestration_sessions(
    sessionId TEXT PRIMARY KEY REFERENCES worker_sessions(id) ON DELETE CASCADE,
    originalId TEXT NOT NULL REFERENCES worker_sessions(id) ON DELETE CASCADE, CHECK(sessionId<>originalId)
  );
  CREATE VIEW IF NOT EXISTS worker_session_jobs AS SELECT j.*,coalesce(l.originalId,j.sessionId) AS nativeSessionId
    FROM worker_jobs j LEFT JOIN orchestration_sessions l ON l.sessionId=j.sessionId;`)
  if (!db.all('PRAGMA table_info(orchestration_handoff_reports)').some(c=>c.name==='seal')) db.transaction(()=>{
    db.db.exec('ALTER TABLE orchestration_handoff_reports ADD COLUMN seal TEXT')
    // Seal legacy receipts once. Never reseal a modified report on restart.
    for (const r of db.all<{messageId:string;sourceId:string;version:number;evidenceVersion:string;conclusion:string}>(
      'SELECT * FROM orchestration_handoff_reports'))
      db.run('UPDATE orchestration_handoff_reports SET seal=? WHERE messageId=? AND version=?',
        reportSeal(r.messageId,r.sourceId,r.evidenceVersion,r.conclusion),r.messageId,r.version)
  })
  if (!db.all('PRAGMA table_info(orchestration_evidence)').some(c=>c.name==='standard'))
    db.db.exec('ALTER TABLE orchestration_evidence ADD COLUMN standard INTEGER NOT NULL DEFAULT 1')
  if (!db.all('PRAGMA table_info(orchestration_pr_decisions)').some(c=>c.name==='resolvedPr'))
    db.db.exec('ALTER TABLE orchestration_pr_decisions ADD COLUMN resolvedPr TEXT')
  if (!db.all('PRAGMA table_info(orchestration_handoffs)').some(c=>c.name==='requireReport'))
    db.db.exec('ALTER TABLE orchestration_handoffs ADD COLUMN requireReport INTEGER NOT NULL DEFAULT 0 CHECK(requireReport IN (0,1))')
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
  targetBinding: string | null
  replyTo: string | null
  consumedBy: string | null
  createdAt: number
}

export const dispatchRecord = (db: Database, id: string) =>
  db.get<OrchestrationDispatch>('SELECT * FROM orchestration_dispatches WHERE id=?',id)

// Only direct edges within the same run are inputs. A retry replaces the
// failed attempt as a dependency, but its old report stays in the archive.
export function dependencyInputs(db: Database, dispatchIds: string[]) {
  return db.all<{consumer:string;taskId:string;key:string;result:string;status:string}>(`SELECT d.id AS consumer,
    p.id AS taskId,coalesce(j.key,p.title) AS key,substr(coalesce(j.result,p.result),1,2000) AS result,
    coalesce(j.state,p.state) AS status
    FROM orchestration_dispatches d JOIN orchestration_tasks t ON t.id=d.taskId
    JOIN orchestration_dependencies e ON e.taskId=t.id
    JOIN orchestration_tasks p ON p.id=e.dependencyId AND p.runId=t.runId
    LEFT JOIN worker_jobs j ON j.id=(SELECT prior.id FROM orchestration_dispatches prior
      WHERE prior.taskId=p.id ORDER BY prior.rowid DESC LIMIT 1)
    WHERE d.id IN (SELECT value FROM json_each(?)) ORDER BY e.rowid`,JSON.stringify(dispatchIds))
}

export function questionFor(db: Database, id: string) {
  return db.get<Mail>(`SELECT m.* FROM orchestration_messages m WHERE m.type='question' AND (m.targetId=?
    OR m.id=(SELECT d.questionId FROM worker_batches b JOIN worker_jobs j ON j.batchId=b.id
      JOIN orchestration_dispatches d ON d.id=j.id WHERE b.resumeTaskId=? AND d.questionId IS NOT NULL LIMIT 1))`,id,id)
}

// Only a real group consultation can issue a one-question read grant. The
// recipient cannot exchange it for a different chat, author or artifact.
export function verifyArtifactGrant(db: Database, messageId: string, dispatchId: string, rootId: string,
    chatId: string, recipient: string) {
  const grant=db.get<{version:string}>(`SELECT g.version FROM orchestration_artifacts g
    JOIN orchestration_messages m ON m.id=g.messageId AND m.dispatchId=g.dispatchId
    JOIN collaboration_roots r ON r.id=m.rootId AND r.stopped=0 AND r.chatId=? AND r.ownerId=m.sender
    JOIN worker_session_jobs j ON j.id=g.dispatchId AND j.rootId=r.id
    JOIN worker_sessions s ON s.id=j.nativeSessionId AND s.ownerId=m.sender AND s.chatId=r.chatId
    JOIN tasks t ON t.id=m.targetId AND t.botId=m.recipient AND t.chatId=r.chatId
    JOIN members a ON a.chatId=r.chatId AND a.botId=m.sender
    JOIN members b ON b.chatId=r.chatId AND b.botId=m.recipient
    JOIN chats c ON c.id=r.chatId AND c.kind='group'
    WHERE g.messageId=? AND g.dispatchId=? AND m.rootId=? AND m.type='question' AND m.recipient=?
      AND j.state='succeeded' AND s.writable=1 AND g.version=j.artifact AND g.origin=s.sourceIdentity
      AND NOT EXISTS(SELECT 1 FROM worker_session_jobs x JOIN worker_jobs xj ON xj.id=x.id
        WHERE x.nativeSessionId=s.id AND xj.rowid>(SELECT rowid FROM worker_jobs WHERE id=j.id))`,
    chatId,messageId,dispatchId,rootId,recipient)
  if (!grant || !/^[0-9a-f]{64}$/u.test(grant.version)) throw new Error('本群咨询的产物授权或交付版本已失效。')
  return grant.version
}
