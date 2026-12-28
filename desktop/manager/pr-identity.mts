import { pullRequest } from '../bot-item-links.mts'
import { worktreeGit } from '../chat-worktrees.mts'
import { workspaceHead, type PullRequestState, type WorkspaceHead } from '../github-pr-state.mts'
import { artifactVersion, deliveredCheckout } from '../workers/directory.mts'
import { jobFor, sessionFor, type WorkerContext } from '../workers/store.mts'
import type { Database } from '../database.mts'

export function connected(ws:WorkerContext,botId:string) {
  const grants=ws.db.all<{revision:string}>(`SELECT revision FROM bot_native_grants WHERE botId=?
    AND provider='github' AND state='connected' AND secret IS NOT NULL LIMIT 2`,botId)
  if (grants.length!==1 || !grants[0]?.revision || !ws.botServices.config(botId).active)
    throw new Error('请确认此 Bot 唯一可用的 GitHub 连接和工具设置。')
  return grants[0].revision
}

function remoteName(value:string) {
  // Extract the portable repository only. Do not return the remote URL,
  // any embedded credentials, stderr, Git metadata or local paths.
  const match=/^(?:https:\/\/(?:[^/\s]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w-]+\/[\w.-]+)$/iu.exec(value.trim())
  const name=match?.[1]?.replace(/\.git$/iu,'').toLowerCase()
  if (!name || !pullRequest(name+'#1')) throw new Error('无法确认 Worker 的 GitHub 仓库。')
  return name
}

async function checkoutHead(ws:Pick<WorkerContext,'db'|'root'>,dispatchId:string,signal:AbortSignal) {
  const job=jobFor(ws.db,dispatchId)
  const session=sessionFor(ws.db,job.sessionId)
  const bounded=AbortSignal.any([signal,AbortSignal.timeout(15_000)])
  try {
    const {row,repo}=await deliveredCheckout(ws.db,ws.root,session,bounded)
    if (!repo) return
    const git=(...args:string[])=>worktreeGit(row.root,args,bounded)
    const repository=remoteName(await git('remote','get-url','origin'))
    const branch=(await git('symbolic-ref','--short','HEAD')).trim()
    const head=(await git('rev-parse','--verify','HEAD^{commit}')).trim()
    if (await git('status','--porcelain','--untracked-files=all') ||
        job.artifact && job.artifact!==await artifactVersion(row,bounded) ||
        (await git('rev-parse','--verify','HEAD^{commit}')).trim()!==head) throw new Error('dirty')
    return workspaceHead.parse({repository,branch,head})
  } catch {
    signal.throwIfAborted()
    throw new Error('无法核实 Worker 工作树、仓库和交付版本，请确认分支、提交和未提交的改动。')
  }
}

// Capture at the trusted worker_done receipt, before the model exits or
// anyone else can offer a different checkout as the source of its report.
// A non-Git, dirty or detached checkout can still return ordinary evidence.
export async function reportHead(ws:WorkerContext,dispatchId:string,signal:AbortSignal) {
  try { return await checkoutHead(ws,dispatchId,signal) }
  catch { signal.throwIfAborted(); return undefined }
}

export function reportedHead(db:Database,dispatchId:string) {
  const row=db.get<WorkspaceHead>(`SELECT h.repository,h.branch,h.head FROM orchestration_report_heads h
    JOIN worker_dispatches d ON d.taskId=h.attemptId AND d.jobId=h.dispatchId AND d.role IN ('work','resume')
    JOIN tasks t ON t.id=d.taskId AND t.status='done' AND t.verifiedKey<>''
    JOIN worker_jobs j ON j.id=d.jobId AND j.state='succeeded'
    WHERE h.dispatchId=? AND d.report IS NOT NULL`,dispatchId)
  return row && workspaceHead.parse(row)
}

export async function workerHead(ws:Pick<WorkerContext,'db'|'root'>,dispatchId:string,signal:AbortSignal) {
  const local=await checkoutHead(ws,dispatchId,signal)
  const report=reportedHead(ws.db,dispatchId)
  if (local?.repository!==report?.repository || local?.branch!==report?.branch || local?.head!==report?.head)
    throw new Error('无法确认报告时的仓库、分支和提交，或交付版本已经变化。请由 Worker 重新核对。')
  return local
}

export function matchesPr(local:WorkspaceHead,pr:string,snapshot:PullRequestState) {
  return pr.startsWith(local.repository+'#') && snapshot.headRepo===local.repository &&
    snapshot.head===local.head && snapshot.branch===local.branch
}

// A directory-only investigation may monitor an explicitly supplied external
// PR. It never produces a claim that this Worker delivered that Git commit.
export async function resolveDelivery(ws:WorkerContext,actor:string,revision:string,signal:AbortSignal,dispatchId:string,requested?:string) {
  const local=await workerHead(ws,dispatchId,signal)
  const github=ws.botServices.nativeConnectors
  const pr=requested ?? (local && await github.workerPr(actor,revision,local,signal))
  if (!pr) throw new Error('请指定外部 PR，或使用带 GitHub 仓库的 Worker。')
  if (local && !pr.startsWith(local.repository+'#')) throw new Error('PR 与 Worker 的仓库不符。')
  const snapshot=await github.pullRequest(actor,revision,pr,signal)
  if (local && !matchesPr(local,pr,snapshot)) throw new Error('PR 来源仓库、分支或提交与 Worker 不符。')
  const after=await workerHead(ws,dispatchId,signal)
  if (local ? !after || !matchesPr(after,pr,snapshot) : after)
    throw new Error('读取 GitHub 期间 Worker 工作树已改变。')
  return {pr,local,snapshot}
}

export function rememberPr(db:Database,dispatchId:string,pr:string,local:WorkspaceHead) {
  const version=jobFor(db,dispatchId).artifact
  const bound=db.get<{pr:string;head:string;branch:string;version:string|null}>(
    'SELECT * FROM orchestration_worker_prs WHERE dispatchId=?',dispatchId)
  if (bound) {
    if (bound.pr!==pr || bound.head!==local.head || bound.branch!==local.branch || bound.version!==version)
      throw new Error('此 Worker 已绑定其他 PR 或交付版本，请确认新的派发。')
    return
  }
  db.run('INSERT INTO orchestration_worker_prs(dispatchId,pr,repository,branch,head,version) VALUES(?,?,?,?,?,?)',
    dispatchId,pr,local.repository,local.branch,local.head,version)
}
