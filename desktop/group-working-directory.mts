import type { WorkspaceResources } from './workspace-resources.mts'
import { errorStderr } from './errors.mts'
import type { NativeThread } from './rows.mts'
import type { Actor } from './workspace-types.mts'
import { createHash } from 'node:crypto'
import { readdir, realpath } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { worktreeGit } from './chat-worktrees.mts'
import { ensureMemberWorktree, memberWorktree, resolveMemberWorktree } from './member-worktrees.mts'

export type GroupDirectoryContext = Pick<WorkspaceResources, 'db' | 'root' | 'lifetime'> & {
  ensureChatDirectory(chatId: string, bot: Actor): Promise<string>
  ensureDirectory(cwd: string, bot: Actor): Promise<string>
}

const leases = new WeakMap<GroupDirectoryContext, Set<{path: string; done: Promise<void>}>>()

// A historical thread can share a checkout with another chat or use a nested project folder.
export function checkoutPathsOverlap(a: string,b: string) {
  return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep) || b.startsWith(a.endsWith(sep) ? a : a + sep)
}

export async function leaseGroupCheckout(workspace: GroupDirectoryContext, path: string, signal = workspace.lifetime.signal) {
  signal.throwIfAborted()
  let queue = leases.get(workspace)
  if (!queue) leases.set(workspace,queue = new Set())
  const ahead = [...queue].filter(lease => checkoutPathsOverlap(lease.path,path))
  const done = Promise.withResolvers<void>()
  const lease = {path,done:done.promise}
  queue.add(lease)
  const release = () => { queue.delete(lease); done.resolve() }
  if (ahead.length) {
    const stopped = Promise.withResolvers<void>()
    const abort = () => stopped.reject(signal.reason)
    signal.addEventListener('abort',abort,{once:true})
    try {
      await Promise.race([Promise.all(ahead.map(item => item.done)),stopped.promise])
      signal.throwIfAborted()
    } catch (error) {
      release()
      throw error
    } finally {
      signal.removeEventListener('abort',abort)
    }
  }
  return release
}

export async function checkoutRoot(cwd: string, signal: AbortSignal) {
  try {
    return await realpath((await worktreeGit(cwd,['rev-parse','--show-toplevel'],signal)).replace(/\r?\n$/,''))
  } catch (error) {
    if (errorStderr(error).includes('not a git repository')) return realpath(cwd)
    throw error
  }
}

async function scratchDirectory(workspace: GroupDirectoryContext,chatId: string,bot: Actor,sourceCwd: string) {
  const managed = join(workspace.root,'workspaces')
  if (sourceCwd !== join(managed,chatId) || bot.cwd) return sourceCwd
  const { n } = workspace.db.required<{ n: number }>(`SELECT count(*) AS n FROM members m JOIN bots b ON b.id=m.botId
    JOIN account_details a ON a.id=b.accountId WHERE m.chatId=? AND b.archived=0 AND b.cwd=''
    AND coalesce(a.cwd,'')=''`,chatId)
  // An empty chat scratch area has no base revision. Give each unconfigured worker its
  // own sibling directory; preserve a populated directory the user may already be using.
  if (n < 2 || (await readdir(sourceCwd)).length) return sourceCwd
  const id = createHash('sha256').update(JSON.stringify([chatId,bot.id])).digest('hex')
  const name = 'member-' + id
  const cwd = await workspace.ensureDirectory(join(managed,name),bot)
  if (await realpath(cwd) !== join(await realpath(managed),name))
    throw new Error('成员工作目录已移动，请恢复原目录。')
  return cwd
}

export async function groupRunDirectory(workspace: GroupDirectoryContext, {chatId,bot,thread,permission,parallelWorker = false,signal = workspace.lifetime.signal}: {chatId:string; bot:Actor; thread?:Pick<NativeThread, 'cwd'>; permission:string; parallelWorker?:boolean; signal?:AbortSignal}) {
  signal.throwIfAborted()
  const scope = {chatId,botId:bot.id}
  const stored = memberWorktree(workspace.db,chatId,bot.id)
  const fork = workspace.db.get<{ cwd: string }>('SELECT cwd FROM fork_member_context WHERE chatId=? AND botId=?',chatId,bot.id)
  let tree, cwd, detachedSession
  if (stored?.gitDir) {
    tree = await resolveMemberWorktree(workspace,{...scope, expectedCwd:thread?.cwd})
  } else if (thread?.cwd || fork?.cwd) {
    cwd = await workspace.ensureDirectory(thread?.cwd || fork!.cwd,bot)
    if (parallelWorker) {
      // A native thread or fork can pin multiple members to the same older Git checkout.
      // Keep that binding intact and run parallel assignments on the member's separate branch.
      tree = await ensureMemberWorktree(workspace,{...scope,sourceCwd:cwd,parallel:true})
      detachedSession = Boolean(tree)
    }
  } else {
    const sourceCwd = await workspace.ensureChatDirectory(chatId,bot)
    tree = await ensureMemberWorktree(workspace,{...scope,sourceCwd})
    if (!tree) cwd = await scratchDirectory(workspace,chatId,bot,sourceCwd)
  }
  signal.throwIfAborted()
  cwd = tree?.cwd || cwd
  if (!cwd) throw new Error('找不到群成员的工作目录。')
  const leaseRoot = tree?.root || await checkoutRoot(cwd,signal)
  const release = permission === 'read-only' || permission === 'plan' ? undefined :
    await leaseGroupCheckout(workspace,leaseRoot,signal)
  return {cwd, leaseRoot, ...(tree && {baseCommit:tree.baseCommit, branch:tree.branch}),
    ...(detachedSession && {detachedSession:true}), ...(release && {release})}
}
