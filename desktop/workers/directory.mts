import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, readdir, readlink, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { z } from 'zod'
import { storedJson } from '../../shared/guards.mts'
import { botHomesRoot, legacyBotFolder } from '../bot-home-storage.mts'
import { makeWorktreeParents, managedWorktreeRoot, worktreeGit } from '../chat-worktrees.mts'
import { errorCode, errorStderr } from '../errors.mts'
import { chatProjectCwd } from '../projects.mts'
import { dispatchRecord, verifyArtifactGrant } from '../manager/store.mts'
import type { QueuedTurn } from '../workspace-types.mts'
import type { Database } from '../database.mts'
import { batchFor, checkedJobs, jobFor, sessionFor, specsFor, type Job, type WorkerSession } from './store.mts'

const checkoutSchema = z.object({
  cwd:z.string(), identity:z.string(), root:z.string(), rootIdentity:z.string(),
  branch:z.string().optional(), base:z.string().optional(), gitDir:z.string().optional(),
})
export type Checkout = z.output<typeof checkoutSchema>
const clean = (s: string) => s.replace(/\r?\n$/u,'')
const inside = (base: string, name: string) => {
  const diff = relative(base,name)
  return !isAbsolute(diff) && diff!=='..' && !diff.startsWith('..'+sep)
}
export async function identity(path: string) {
  const info = await stat(path,{bigint:true})
  if (!info.isDirectory()) throw new Error('Worker 工作目录不可用。')
  return info.dev+':'+info.ino
}
// The host may have originally launched a session through /var on macOS.
// Preserve the native path, but never let a retargeted alias change the inode.
export async function verifyOrigin(path: string, expected: string) {
  if (!isAbsolute(path) || await identity(path)!==expected)
    throw new Error('协调者工作目录已移动或替换。')
}
export async function verifyPath(path: string, expected: string) {
  if (!isAbsolute(path) || await realpath(path)!==path || await identity(path)!==expected)
    throw new Error('Worker 工作目录已移动或替换。')
}

export async function sourceDirectory(db: Database, root: string, task: Pick<QueuedTurn,'bot'|'chatId'>, cwd: string, prepare=true) {
  const path = await realpath(cwd)
  const canonicalRoot = await realpath(root)
  const home = await realpath(botHomesRoot(root)).catch(error=>{
    if (errorCode(error)==='ENOENT') return botHomesRoot(canonicalRoot)
    throw error
  })
  const legacy = legacyBotFolder(canonicalRoot,task.bot.id)
  if (!inside(home,path) && !inside(legacy,path)) return path
  // A private Bot normally starts in its own home. Do not treat SOUL.md,
  // memory and connector configuration as the worker's project.
  const project = chatProjectCwd(db,task.chatId) || task.bot.cwd
  if (project) {
    const selected = await realpath(project)
    if (inside(home,selected) || inside(legacy,selected)) throw new Error('不能将 Bot 私人目录作为 Worker 项目。')
    return selected
  }
  const sandbox = join(await realpath(root),'workspaces','worker-'+createHash('sha256')
    .update(JSON.stringify([task.chatId,task.bot.id])).digest('hex'))
  if (!prepare) return sandbox
  await mkdir(sandbox,{recursive:true,mode:0o700})
  if (await realpath(sandbox)!==sandbox) throw new Error('Worker 临时工作目录已替换。')
  return sandbox
}

export async function repository(cwd: string, signal: AbortSignal) {
  try { return await realpath(clean(await worktreeGit(cwd,['rev-parse','--show-toplevel'],signal))) }
  catch (error) {
    if (errorStderr(error).includes('not a git repository')) return null
    throw error
  }
}

export function checkout(session: WorkerSession) {
  const result = checkoutSchema.safeParse(storedJson(session.directory))
  if (!result.success || !inside(result.data.root,result.data.cwd)) throw new Error('Worker 工作树记录无效。')
  return result.data
}
export async function verifyCheckout(row: Checkout, signal: AbortSignal) {
  await verifyPath(row.cwd,row.identity)
  await verifyPath(row.root,row.rootIdentity)
  if (row.branch) {
    const branch = clean(await worktreeGit(row.root,['symbolic-ref','--short','HEAD'],signal))
    const gitDir = clean(await worktreeGit(row.root,['rev-parse','--absolute-git-dir'],signal))
    if (branch!==row.branch || gitDir!==row.gitDir) throw new Error('Worker 的工作树或分支已变更。')
  }
}

async function allocate(db: Database, root: string, session: WorkerSession, signal: AbortSignal, placement?: string) {
  const repo = await repository(session.source,signal)
  const direct = async (base: string): Promise<Checkout> => ({cwd:session.source,identity:session.sourceIdentity,
    root:base,rootIdentity:await identity(base)})
  const isolated=placement==='new-child' || placement==='new-top-level'
  if (isolated && !repo) throw new Error('只有 Git 项目能创建独立工作树。')
  if (placement==='current' || !isolated && !session.writable || !repo) return direct(repo || session.source)
  const managed = await managedWorktreeRoot(root,[repo])
  const name = 'worker-'+session.id
  const target = join(managed,name)
  if (!/^[a-f0-9-]{36}$/u.test(session.id) || !inside(managed,target)) throw new Error('Worker 会话编号无效。')
  const branch = 'boteam/'+name
  const cwd = join(target,relative(repo,session.source))
  // Persist the precise commit before touching Git. A crash between worktree
  // registration and the first native turn may only adopt the same clean tree.
  let base = db.get<{base:string}>('SELECT base FROM worker_allocations WHERE sessionId=?',session.id)?.base
  if (!base) {
    base = clean(await worktreeGit(repo,['rev-parse','--verify','HEAD^{commit}'],signal))
    db.run('INSERT INTO worker_allocations(sessionId,base) VALUES(?,?)',session.id,base)
  }
  const exists = await lstat(target).catch(error=>{
    if (errorCode(error)!=='ENOENT') throw error
    return null
  })
  if (!exists) await worktreeGit(repo,['worktree','add','--quiet','-b',branch,'--',target,base],signal)
  else if (!exists.isDirectory() || await realpath(target)!==target ||
      clean(await worktreeGit(target,['rev-parse','--path-format=absolute','--git-common-dir'],signal))!==
      clean(await worktreeGit(repo,['rev-parse','--path-format=absolute','--git-common-dir'],signal)) ||
      clean(await worktreeGit(target,['rev-parse','HEAD'],signal))!==base ||
      await worktreeGit(target,['status','--porcelain','--untracked-files=all'],signal))
    throw new Error('中断的 Worker 工作树已发生变化，请人工核对。')
  await makeWorktreeParents(target,cwd)
  return {root:target,rootIdentity:await identity(target),cwd,identity:await identity(cwd),branch,base,
    gitDir:clean(await worktreeGit(target,['rev-parse','--absolute-git-dir'],signal))}
}

async function verifyAllocation(db:Database,root:string,source:WorkerSession,row:Checkout,signal:AbortSignal) {
  const repo = await repository(source.source,signal)
  if (repo && db.get('SELECT 1 FROM worker_allocations WHERE sessionId=?',source.id)) {
    const name='worker-'+source.id
    const target=join(await realpath(root),'worktrees',name)
    const allocation = db.get<{base:string}>('SELECT base FROM worker_allocations WHERE sessionId=?',source.id)
    if (!allocation || allocation.base!==row.base || row.root!==target || row.branch!=='boteam/'+name ||
        row.cwd!==join(target,relative(repo,source.source)))
      throw new Error('Worker 的工作树与原始分配不符。')
  } else if (row.cwd!==source.source || row.root!==(repo || source.source) || row.branch)
    throw new Error('Worker 的目录与原始项目不符。')
  await verifyCheckout(row,signal)
  return repo
}

// Read an existing checkout without allocating a directory, updating a
// session or launching a Worker. Recheck both the source and the worktree.
export async function deliveredCheckout(db:Database,root:string,session:WorkerSession,signal:AbortSignal) {
  await verifyPath(session.source,session.sourceIdentity)
  const row=checkout(session)
  const repo=await verifyAllocation(db,root,session,row,signal)
  return {row,repo}
}

export async function workerDirectory(db: Database, root: string, job: Job, signal: AbortSignal) {
  const session = sessionFor(db,job.sessionId)
  await verifyPath(session.source,session.sourceIdentity)
  const jobs = checkedJobs(db,batchFor(db,job.batchId))
  const specs = specsFor(jobs)
  const spec = specs.get(job.key)
  if (!spec) throw new Error('Worker 工作记录无效。')
  const writer = spec.reviewOf ? jobFor(db,spec.reviewOf) : jobs.find(row=>row.key===spec.artifactFrom)
  if ((spec.artifactFrom || spec.reviewOf) && (!writer || writer.state!=='succeeded' || !writer.artifact))
    throw new Error('评审工作没有对应的产物版本。')
  // A chain such as edit → test → review must stay on the writer's actual
  // checkout even if a cached directory and its native thread are both moved.
  let owner = writer
  while (owner && owner.batchId===job.batchId) {
    const from = specs.get(owner.key)
    if (from?.reviewOf) {
      owner=jobFor(db,from.reviewOf)
      break
    }
    if (!from?.artifactFrom) break
    owner=jobs.find(j=>j.key===from.artifactFrom)
  }
  const original = owner && sessionFor(db,owner.sessionId)
  const delivery=dispatchRecord(db,job.id)
  if (delivery?.questionId) {
    if (!original || !writer || !spec.reviewOf || session.writable || spec.mode!=='review' || spec.allowChildren ||
        delivery.worktree!=='dispatch:'+writer.id || writer.rootId!==job.rootId || job.depth!==1 ||
        writer.artifact!==verifyArtifactGrant(db,delivery.questionId,writer.id,job.rootId,session.chatId,session.ownerId))
      throw new Error('本次咨询的只读产物授权失效。')
    await verifyPath(original.source,original.sourceIdentity)
  } else if (original && (original.ownerId!==session.ownerId || original.chatId!==session.chatId ||
      original.source!==session.source || original.sourceIdentity!==session.sourceIdentity))
    throw new Error('历史产物与本轮项目或协调者不匹配。')
  const placement=delivery?.worktree
  const row = original ? checkout(original) :
    session.directory ? checkout(session) : await allocate(db,root,session,signal,placement)
  if (original && session.directory && row.cwd!==checkout(session).cwd)
    throw new Error('复核目录与上次交付不符。')
  if (original || session.directory) await verifyAllocation(db,root,original || session,row,signal)
  else await verifyCheckout(row,signal)
  signal.throwIfAborted()
  if (!session.directory)
    db.run('UPDATE worker_sessions SET directory=? WHERE id=? AND directory IS NULL',JSON.stringify(row),session.id)
  return {row, expected:writer?.artifact ?? null, deliveryJobId:session.writable ? job.id : undefined,
    capture:!!session.writable || !!writer || [...specs.values()].some(s=>s.artifactFrom===job.key)}
}

// Fingerprint tracked changes, the index and untracked bytes. A dirty patch
// can change without changing HEAD or the porcelain status flags.
export async function artifactVersion(row: Checkout, signal: AbortSignal) {
  await verifyCheckout(row,signal)
  const hash = createHash('sha256')
  const repo = await repository(row.cwd,signal)
  let count=0
  async function add(file: string) {
    signal.throwIfAborted()
    if (++count>30_000) throw new Error('目录过大，无法可靠核验 Worker 产物版本。')
    const path = join(row.root,file)
    if (!inside(row.root,path)) throw new Error('产物路径无效。')
    const info = await lstat(path)
    hash.update(JSON.stringify([file,info.mode,info.size]))
    if (info.isSymbolicLink()) hash.update(await readlink(path))
    else if (info.isFile()) {
      for await (const data of createReadStream(path,{signal})) hash.update(data)
    } else if (info.isDirectory() && !repo) {
      for (const child of (await readdir(path)).sort()) await add(join(file,child))
    } else throw new Error('目录中含有无法核验的特殊文件。')
  }
  if (repo) {
    if (repo!==row.root) throw new Error('Worker 产物的仓库已更改。')
    const git = (args: string[])=>worktreeGit(repo,args,signal)
    hash.update(await git(['rev-parse','HEAD']))
    hash.update(await git(['ls-files','--stage','-z']))
    hash.update(await git(['diff','HEAD','--binary','--full-index','--no-ext-diff','--no-textconv','--']))
    for (const file of (await git(['ls-files','--others','--exclude-standard','-z'])).split('\0').filter(Boolean)) await add(file)
  } else for (const child of (await readdir(row.root)).sort()) await add(child)
  return hash.digest('hex')
}
