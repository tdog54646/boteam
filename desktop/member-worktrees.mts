import type { WorkspaceResources } from './workspace-resources.mts'
import { errorCode, errorStderr } from './errors.mts'
import type { Database } from './database.mts'
import { randomUUID } from 'node:crypto'
import { lstat, realpath, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { makeWorktreeParents, managedWorktreeRoot, worktreeGit } from './chat-worktrees.mts'
import { listGitWorktrees } from './panel-git.mts'

type MemberWorktreeContext = Pick<WorkspaceResources, 'db' | 'root' | 'lifetime'>

interface CheckoutScope {chatId: string; botId: string; sourceCwd: string; parallel?: boolean}
export interface MemberWorktree extends Omit<CheckoutScope, 'parallel'> {
  sourceRoot: string
  root: string
  cwd: string
  branch: string
  baseCommit: string
  gitDir: string | null
  rootIdentity: string | null
}
const pending = new WeakMap<MemberWorktreeContext, Map<string, ReturnType<typeof prepare>>>()
const pathOutput = (stdout: string) => stdout.replace(/\r?\n$/, '')
const tableFor = (parallel?: boolean) => parallel ? 'parallel_member_worktrees' : 'member_worktrees'

export function initMemberWorktrees(db: Database) {
  for (const table of [tableFor(false),tableFor(true)]) {
    db.db.exec(`CREATE TABLE IF NOT EXISTS ${table} (
      chatId TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      botId TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      sourceCwd TEXT NOT NULL, sourceRoot TEXT NOT NULL, root TEXT NOT NULL UNIQUE,
      cwd TEXT NOT NULL, branch TEXT NOT NULL, baseCommit TEXT NOT NULL,
      gitDir TEXT, rootIdentity TEXT, PRIMARY KEY(chatId,botId)
    )`)
  }
}

export function memberWorktree(db: Database, chatId: string, botId: string, parallel = false) {
  return db.get<MemberWorktree>(`SELECT * FROM ${tableFor(parallel)} WHERE chatId=? AND botId=?`, chatId, botId)
}

function requireMember(db: Database, chatId: string, botId: string) {
  const member = db.get<{ name: string }>(`SELECT b.name FROM bots b JOIN members m ON m.botId=b.id
    JOIN chats c ON c.id=m.chatId WHERE c.kind='group' AND c.id=? AND b.id=? AND b.archived=0`, chatId, botId)
  if (!member) throw new Error('工作树只供当前群的成员使用。')
  return member
}

async function checkoutIdentity(row: MemberWorktree, signal: AbortSignal) {
  // Both the registered path and Git's administrative directory must match. A directory
  // replaced with a link, another checkout, or a worktree of another branch is not this task.
  const [info, cwd, gitDir, registered] = await Promise.all([
    lstat(row.root, { bigint:true }), realpath(row.cwd),
    worktreeGit(row.root, ['rev-parse','--absolute-git-dir'], signal).then(pathOutput),
    listGitWorktrees(row.sourceRoot, signal),
  ])
  if (!info.isDirectory() || cwd !== row.cwd || !(await stat(cwd)).isDirectory() ||
      !registered.some(tree => tree.path === row.root && tree.branch === row.branch && !tree.prunable))
    throw new Error('成员工作树已移动或切换分支，请恢复原工作树。')
  const rootIdentity = info.dev + ':' + info.ino
  if (row.gitDir && (gitDir !== row.gitDir || rootIdentity !== row.rootIdentity))
    throw new Error('成员工作树已替换，请恢复原工作树。')
  return { gitDir, rootIdentity }
}

export async function resolveMemberWorktree(workspace: MemberWorktreeContext, { chatId, botId, expectedCwd, parallel = false }: {chatId:string; botId:string; expectedCwd?:string; parallel?:boolean}) {
  const { db, lifetime } = workspace
  requireMember(db, chatId, botId)
  const row = memberWorktree(db, chatId, botId, parallel)
  if (!row?.gitDir || (expectedCwd !== undefined && row.cwd !== expectedCwd))
    throw new Error('此任务未绑定到预期的成员工作树。')
  await checkoutIdentity(row, lifetime.signal)
  return row
}

async function reserve(workspace: MemberWorktreeContext, chatId: string, botId: string, sourceCwd: string, parallel: boolean) {
  const { db, lifetime } = workspace
  const member = requireMember(db, chatId, botId)
  let sourceRoot
  try {
    sourceRoot = await realpath(pathOutput(await worktreeGit(sourceCwd,['rev-parse','--show-toplevel'],lifetime.signal)))
  } catch (error) {
    if (errorStderr(error).includes('not a git repository')) return null
    throw error
  }
  let baseCommit
  try {
    baseCommit = pathOutput(await worktreeGit(sourceRoot,['rev-parse','--verify','HEAD^{commit}'],lifetime.signal))
  } catch (error) {
    // An unborn branch has no revision to branch from. Keep these first writers on the
    // existing directory lease, without creating an artificial commit in the user's repo.
    const status = await worktreeGit(sourceRoot,['--no-optional-locks','status','--porcelain=v2','--branch',
      '--untracked-files=no','--ignore-submodules=all'],lifetime.signal)
    if (status.split('\n').includes('# branch.oid (initial)')) return null
    throw error
  }
  const managed = await managedWorktreeRoot(workspace.root, [sourceRoot])
  const slug = member.name.normalize('NFKC').replace(/[^\p{L}\p{N}_-]+/gu,'-').slice(0,32) || 'bot'
  const name = slug + '-' + randomUUID(), root = join(managed,name)
  // Reserve before touching Git. On restart we can find the same directory, branch and base.
  db.run(`INSERT INTO ${tableFor(parallel)}(chatId,botId,sourceCwd,sourceRoot,root,cwd,branch,baseCommit)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(chatId,botId) DO NOTHING`,
    chatId,botId,sourceCwd,sourceRoot,root,join(root,relative(sourceRoot,sourceCwd)),'boteam/' + name,baseCommit)
  return memberWorktree(db,chatId,botId,parallel)
}

async function prepare(workspace: MemberWorktreeContext, {chatId,botId,sourceCwd,parallel = false}: CheckoutScope) {
  const { db, lifetime } = workspace
  requireMember(db, chatId, botId)
  const canonical = await realpath(sourceCwd)
  const row = memberWorktree(db,chatId,botId,parallel) || await reserve(workspace,chatId,botId,canonical,parallel)
  if (!row) return null
  if (canonical !== row.sourceCwd && canonical !== row.cwd)
    throw new Error('工作树的来源目录与此成员已绑定的项目不符。')
  if (row.gitDir) return resolveMemberWorktree(workspace,{chatId,botId,parallel})

  const exists = await lstat(row.root).catch(error => {
    if (errorCode(error) !== 'ENOENT') throw error
    return null
  })
  if (exists) {
    // Recover only a finished Git checkout from an interrupted allocation.
    if (!exists.isDirectory() || await realpath(row.root) !== row.root ||
        !(await listGitWorktrees(row.sourceRoot,lifetime.signal)).some(tree =>
          tree.path === row.root && tree.branch === row.branch && tree.commit === row.baseCommit && !tree.locked) ||
        await worktreeGit(row.root,['status','--porcelain','--untracked-files=all'],lifetime.signal))
      throw new Error('成员工作树创建曾被中断，目录中已有改动，请先检查：' + row.root)
  } else {
    await worktreeGit(row.sourceRoot,['worktree','add','--quiet','-b',row.branch,'--',row.root,row.baseCommit],lifetime.signal)
  }
  await makeWorktreeParents(row.root,row.cwd)
  const { gitDir,rootIdentity } = await checkoutIdentity(row,lifetime.signal)
  requireMember(db,chatId,botId)
  db.run(`UPDATE ${tableFor(parallel)} SET gitDir=?,rootIdentity=? WHERE chatId=? AND botId=?`,
    gitDir,rootIdentity,chatId,botId)
  return memberWorktree(db,chatId,botId,parallel)
}

export async function ensureMemberWorktree(workspace: MemberWorktreeContext, scope: CheckoutScope) {
  let members = pending.get(workspace)
  if (!members) pending.set(workspace, members = new Map())
  const key = JSON.stringify([scope.chatId,scope.botId,tableFor(scope.parallel)])
  const active = members.get(key)
  if (active) {
    await active
    return prepare(workspace,scope)
  }
  const operation = prepare(workspace,scope)
  members.set(key,operation)
  try { return await operation } finally { members.delete(key) }
}
