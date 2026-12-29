import type { Database } from './database.mts'
import type { Task } from '../shared/renderer-models.mts'
import { memberWorktree, type MemberWorktree } from './member-worktrees.mts'
import { gitPosition, pendingPaths } from './panel-git.mts'
import { artifactVersion, identity, type Checkout } from './workers/directory.mts'

export interface DeliveryRange {
  taskId: string
  jobId: string | null
  base: string
  head: string | null
  branch: string
  gitDir: string
  dirtyStart: number
  version: string | null
}

// A job can span several native turns. The first launch owns the base and
// later resumptions advance only the end. This is checkout-local metadata,
// just like member_worktrees and worker_allocations, never a portable grant.
export function initDeliveryRanges(db: Database) {
  db.db.exec(`CREATE TABLE IF NOT EXISTS delivery_ranges(
    taskId TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    jobId TEXT UNIQUE REFERENCES worker_jobs(id) ON DELETE CASCADE,
    base TEXT NOT NULL, head TEXT, branch TEXT NOT NULL, gitDir TEXT NOT NULL,
    dirtyStart INTEGER NOT NULL CHECK(dirtyStart IN (0,1)), version TEXT
  )`)
}

export function attachMemberDeliveries(db: Database, tasks: Task[]) {
  if (!tasks.length || !db.get('SELECT 1 FROM delivery_ranges WHERE jobId IS NULL LIMIT 1')) return
  const rows = db.all<{taskId:string}>(`SELECT taskId FROM delivery_ranges WHERE jobId IS NULL AND head IS NOT NULL
    AND taskId IN (SELECT value FROM json_each(?))`,JSON.stringify(tasks.map(t=>t.id)))
  const recorded = new Set(rows.map(row=>row.taskId))
  for (const task of tasks) if (recorded.has(task.id)) task.memberDelivery = true
}

export async function memberCheckout(tree: MemberWorktree): Promise<Checkout> {
  if (!tree.rootIdentity || !tree.gitDir) throw new Error('成员工作树尚未就绪。')
  return {cwd:tree.cwd,root:tree.root,identity:await identity(tree.cwd),rootIdentity:tree.rootIdentity,
    branch:tree.branch,gitDir:tree.gitDir,base:tree.baseCommit}
}

interface Launch {
  taskId: string
  chatId: string
  botId: string
  cwd: string
  parallel: boolean
  jobId?: string | null
  checkout?: Checkout
}

export async function startDelivery(db: Database, input: Launch, signal: AbortSignal) {
  const {taskId, jobId, cwd} = input
  const tree = !jobId && memberWorktree(db,input.chatId,input.botId,input.parallel)
  if (!jobId && (!tree || tree.cwd !== cwd)) return
  // Failure to observe an optional Git baseline must not cancel a native turn.
  const start = await Promise.all([gitPosition(cwd,signal),pendingPaths(cwd,signal,tree ? tree.root : input.checkout?.root)]).catch(() => null)
  signal.throwIfAborted()
  if (!start) return
  const [position,paths] = start
  const row = tree ? await memberCheckout(tree) : input.checkout
  if (!row || row.branch && (position.branch !== row.branch || position.gitDir !== row.gitDir)) return
  signal.throwIfAborted()
  db.run(`INSERT INTO delivery_ranges(taskId,jobId,base,branch,gitDir,dirtyStart)
    VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING`,taskId,jobId ?? null,position.head,position.branch,position.gitDir,Number(paths.length > 0))
  return async (version?: string) => {
    const end = await gitPosition(cwd,signal).catch(() => null)
    if (!end || end.branch !== position.branch || end.gitDir !== position.gitDir) return
    const fingerprint = jobId ? version : await artifactVersion(row,AbortSignal.any([signal,AbortSignal.timeout(5000)])).catch(() => null)
    signal.throwIfAborted()
    db.run(`UPDATE delivery_ranges SET head=?, version=? WHERE (taskId=? OR jobId=?)
      AND branch=? AND gitDir=?`,end.head,fingerprint ?? null,taskId,jobId ?? null,end.branch,end.gitDir)
  }
}
