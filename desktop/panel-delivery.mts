import { createHash } from 'node:crypto'
import { isRecord } from '../shared/guards.mts'
import { validId } from '../shared/view-guards.mts'
import type { DeliveryComparison, DeliveryTarget, FileChange, PanelCommands } from '../shared/panel-commands.mts'
import type { Database } from './database.mts'
import type { WorkspaceResources } from './workspace-resources.mts'
import { accountBinding } from './manager/version.mts'
import { verifyProjectFolder } from './workers/access.mts'
import { memberCheckout, type DeliveryRange } from './delivery-ranges.mts'
import { memberWorktree, resolveMemberWorktree, type MemberWorktree } from './member-worktrees.mts'
import { committedChanges, committedDiff, commitId, gitPosition, panelChanges, panelDiff, pendingPaths } from './panel-git.mts'
import { artifactVersion, deliveredCheckout, verifyCheckout, type Checkout } from './workers/directory.mts'
import { sessionFor, type WorkerSession } from './workers/store.mts'

type Context = Pick<WorkspaceResources,'db'|'root'|'lifetime'>
type Scope = {chatId:string; botId:string}
type Origin = {tree:MemberWorktree} | {worker:WorkerSession; rootId:string; jobId:string}
type Source = Scope & {
  row: Checkout
  origin: Origin
  range?: DeliveryRange
  version?: string | null
  target?: DeliveryTarget
  check: () => void
}

function unavailable(): never {
  throw new Error('此交付已失效或不属于当前会话和成员。')
}

function owner(db:Database, scope:Scope, taskId:string) {
  if (!validId(taskId) || !db.get(`SELECT 1 FROM tasks t
    LEFT JOIN agent_sessions a ON a.chatId=t.chatId
    LEFT JOIN members m ON m.chatId=t.chatId AND m.botId=t.botId
    LEFT JOIN bots b ON b.id=m.botId AND b.archived=0
    WHERE t.id=? AND t.chatId=? AND t.botId=? AND
      NOT EXISTS(SELECT 1 FROM chat_organization o WHERE o.chatId=t.chatId AND o.archived=1) AND
      (b.accountId=t.accountId OR 'agent:'||a.provider=t.botId)`,taskId,scope.chatId,scope.botId)) unavailable()
}

// Receipt IDs only select from the original host-side relationship. They can
// never supply a path, branch name, ref, or a new permission to edit files.
function workerBinding(db:Database, scope:Scope, target:Extract<DeliveryTarget,{kind:'worker'}>) {
  if (!validId(target.jobId)) unavailable()
  owner(db,scope,target.parentTaskId)
  const job = db.get<{sessionId:string;rootId:string;artifact:string|null}>(`SELECT j.sessionId,j.rootId,j.artifact
    FROM worker_jobs j JOIN worker_batches b ON b.id=j.batchId AND b.rootId=j.rootId
    WHERE j.id=? AND b.parentTaskId=? AND b.chatId=? AND b.actorId=?`,
    target.jobId,target.parentTaskId,scope.chatId,scope.botId)
  if (!job) unavailable()
  const worker = sessionFor(db,job.sessionId)
  if (worker.chatId!==scope.chatId || worker.ownerId!==scope.botId || !worker.directory ||
      !worker.writable || worker.binding!==accountBinding(db.account(worker.accountId))) unavailable()
  verifyProjectFolder(db,target.jobId,scope.chatId,worker.source)
  return {job,worker}
}

async function resolve(ctx:Context, p:PanelCommands['panelChanges'], cwd?:string): Promise<Source | undefined> {
  const {db,lifetime:{signal}} = ctx
  const {chatId,botId,delivery:target} = p
  if (target !== undefined && (!isRecord(target) || (target.kind!=='member' && target.kind!=='worker') ||
      !validId(chatId) || !validId(botId) || p.draft || p.botWorkspace || p.fileTaskId!==undefined)) unavailable()
  if (!chatId || !botId || p.draft) return
  const scope = {chatId,botId}
  if (target?.kind==='worker') {
    const {worker,job} = workerBinding(db,scope,target)
    const {row} = await deliveredCheckout(db,ctx.root,worker,signal)
    signal.throwIfAborted()
    const range = db.get<DeliveryRange>(`SELECT r.* FROM delivery_ranges r JOIN worker_dispatches d
      ON d.taskId=r.taskId AND d.jobId=r.jobId WHERE r.jobId=?`,target.jobId)
    const check = () => {
      signal.throwIfAborted()
      const current = workerBinding(db,scope,target)
      if (current.worker.id!==worker.id || current.worker.directory!==worker.directory || current.job.artifact!==job.artifact) unavailable()
    }
    return {...scope,origin:{worker,rootId:job.rootId,jobId:target.jobId},row,target,range,version:job.artifact,check}
  }
  let parallel = !!p.fileTaskId
  if (target) {
    owner(db,scope,target.taskId)
    const child = db.get<{cwd:string|null;detachedSession:number}>(`SELECT c.cwd,c.detachedSession FROM group_review_children c
      JOIN group_reviews r ON r.id=c.delegationId WHERE c.taskId=? AND r.chatId=? AND r.mode='task'`,target.taskId,chatId)
    if (!child && !db.get('SELECT 1 FROM delivery_ranges WHERE taskId=? AND jobId IS NULL',target.taskId)) unavailable()
    parallel = !!child?.detachedSession
    cwd = child?.cwd ?? undefined
  }
  const recorded = memberWorktree(db,chatId,botId,parallel)
  if (!recorded?.gitDir || (cwd && recorded.cwd!==cwd)) {
    if (target) unavailable()
    return
  }
  const tree = await resolveMemberWorktree(ctx,{...scope,parallel,expectedCwd:cwd})
  const row = await memberCheckout(tree)
  signal.throwIfAborted()
  const range = target && db.get<DeliveryRange>('SELECT * FROM delivery_ranges WHERE taskId=? AND jobId IS NULL',target.taskId)
  const check = () => {
    signal.throwIfAborted()
    if (target) owner(db,scope,target.taskId)
    if (memberWorktree(db,chatId,botId,parallel)?.gitDir!==tree.gitDir ||
        !db.get('SELECT 1 FROM members m JOIN bots b ON b.id=m.botId WHERE m.chatId=? AND m.botId=? AND b.archived=0',chatId,botId))
      unavailable()
  }
  return {...scope,origin:{tree},row,target,range,version:range?.version,check}
}

interface Sibling { name:string; paths:()=>Promise<string[]> }
function siblings(ctx:Context, source:Source): Sibling[] {
  const {db,lifetime:{signal}} = ctx
  const {origin,chatId,botId} = source
  async function paths({cwd,root}:Pick<Checkout,'cwd'|'root'>, base:string, head?:string|null) {
    const tip = head || (await gitPosition(cwd,signal)).head
    const committed = await committedChanges(cwd,base,tip,signal)
    const local = await pendingPaths(cwd,signal,root)
    return committed.files.map(file=>file.path).concat(local)
  }
  if ('tree' in origin) {
    const {tree} = origin
    return db.all<{name:string; id:string; parallel:number}>(`SELECT b.id,b.name,t.parallel FROM (
      SELECT chatId,botId,sourceCwd,gitDir,0 AS parallel FROM member_worktrees
      UNION ALL SELECT chatId,botId,sourceCwd,gitDir,1 FROM parallel_member_worktrees
    ) t JOIN members m USING(chatId,botId) JOIN bots b ON b.id=t.botId
      WHERE t.chatId=? AND t.botId<>? AND t.sourceCwd=? AND t.gitDir IS NOT NULL AND b.archived=0`,
      chatId,botId,tree.sourceCwd).map(peer=>({name:peer.name,async paths(){
        const other = await resolveMemberWorktree(ctx,{chatId,botId:peer.id,parallel:!!peer.parallel})
        return paths(other,other.baseCommit)
      }}))
  }
  return db.all<{name:string; sessionId:string; base:string; head:string|null}>(`SELECT j.key AS name,j.nativeSessionId AS sessionId,r.base,r.head
    FROM worker_session_jobs j JOIN worker_sessions s ON s.id=j.nativeSessionId
    JOIN delivery_ranges r ON r.jobId=j.id WHERE j.rootId=? AND s.chatId=? AND s.ownerId=? AND s.source=?
    AND s.writable=1 AND s.directory IS NOT NULL AND j.id<>? AND j.nativeSessionId<>?`,
    origin.rootId,chatId,botId,origin.worker.source,origin.jobId,origin.worker.id)
    .map(peer=>({name:peer.name,async paths(){
      const {row} = await deliveredCheckout(db,ctx.root,sessionFor(db,peer.sessionId),signal)
      return row.root===source.row.root ? [] : paths(row,peer.base,peer.head)
    }}))
}

// Same paths signal a review opportunity, not necessarily a merge conflict.
async function overlaps(ctx:Context, source:Source, files:FileChange[]) {
  if (!files.length) return false
  const byPath = Map.groupBy(files,file=>file.path)
  const peers = siblings(ctx,source)
  let incomplete = false
  const remaining = peers.values()
  await Promise.all(Array.from({length:Math.min(2,peers.length)},async()=>{
    for (const peer of remaining) {
      try {
        for (const path of new Set(await peer.paths())) {
          for (const file of byPath.get(path) ?? []) {
            if (!file.overlap?.includes(peer.name)) (file.overlap ??= []).push(peer.name)
          }
        }
      } catch {
        ctx.lifetime.signal.throwIfAborted()
        incomplete = true
      }
    }
  }))
  for (const file of files) file.overlap?.sort()
  return incomplete
}

async function readComparison(source:Source,signal:AbortSignal):Promise<DeliveryComparison> {
  const {row,target,range} = source
  const position = await gitPosition(row.cwd,signal).catch(()=>null)
  signal.throwIfAborted()
  const tip = position?.head ?? null
  const matches = !!position && !!range && position.gitDir===range.gitDir && position.branch===range.branch
  const base = target ? (matches ? range.base : null) : row.base
  const head = target ? (matches ? range.head : null) : tip
  const revision = createHash('sha256').update(JSON.stringify([row.identity,target,base,head,tip])).digest('hex')
  const result:DeliveryComparison = {base:commitId(base)?base:null,head:commitId(head)?head:null,tip,revision,
    files:null,added:0,removed:0,changed:target && head && tip!==head ? true : null,dirtyStart:range?.dirtyStart===1}
  if (!result.base || !result.head) return result
  try {
    Object.assign(result,await committedChanges(row.cwd,result.base,result.head,signal))
  } catch {
    signal.throwIfAborted()
  }
  return result
}

async function recheck(source:Source,tip:string|null,signal:AbortSignal) {
  const [,position]=await Promise.all([
    verifyCheckout(source.row,signal),tip ? gitPosition(source.row.cwd,signal) : null,
  ])
  if (position && position.head!==tip) throw new Error('提交已变化，请刷新变更。')
  source.check()
}

export async function deliveryChanges(ctx:Context,p:PanelCommands['panelChanges'],cwd?:string) {
  const signal=ctx.lifetime.signal
  const source=await resolve(ctx,p,cwd)
  if (!source) {
    if (!cwd || p.delivery) return unavailable()
    return panelChanges(cwd,signal)
  }
  const [comparison,current]=await Promise.all([
    readComparison(source,signal),panelChanges(source.row.cwd,signal),
  ])
  if (source.target && source.version && comparison.head && comparison.changed!==true) {
    const version=await artifactVersion(source.row,AbortSignal.any([signal,AbortSignal.timeout(15000)])).catch(()=>null)
    if (version) comparison.changed=version!==source.version
  }
  if (await overlaps(ctx,source,[...current.files,...comparison.files ?? []])) comparison.incompleteOverlap=true
  await recheck(source,comparison.tip,signal)
  return {...current,comparison}
}

export async function deliveryDiff(ctx:Context,p:PanelCommands['panelDiff'],cwd?:string) {
  const signal=ctx.lifetime.signal
  if (p.range!==undefined && p.range!=='working' && p.range!=='committed') unavailable()
  const source=await resolve(ctx,p,cwd)
  if (!source) {
    if (!cwd || p.delivery || p.range==='committed') return unavailable()
    return panelDiff(cwd,p,signal)
  }
  const {row}=source
  if (p.range!=='committed') {
    const result=await panelDiff(row.cwd,p,signal)
    await recheck(source,null,signal)
    return result
  }
  const {base,head,tip,revision,files}=await readComparison(source,signal)
  if (!base || !head || p.revision!==revision || !files?.some(file=>file.path===p.path))
    throw new Error('交付或文件已变化，请刷新变更。')
  const result=await committedDiff(row.cwd,base,head,p.path,signal)
  await recheck(source,tip,signal)
  return result
}
