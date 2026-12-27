import { accountProvider, isManagedProvider } from '../../shared/provider-accounts.mts'
import type { BotDelegations } from '../bot-delegations.mts'
import { legacyBotFolder } from '../bot-home-storage.mts'
import type { ComposerSettings } from '../composer.mts'
import type { Database } from '../database.mts'
import type { GroupReviews } from '../group-reviews.mts'
import type { groupRunDirectory } from '../group-working-directory.mts'
import { memberWorktree, type resolveMemberWorktree } from '../member-worktrees.mts'
import { answerRoute, verifyDispatch } from '../workers/access.mts'
import { artifactVersion, verifyCheckout, verifyOrigin, workerDirectory } from '../workers/directory.mts'
import { batchFor, dispatchFor, jobsFor, specsFor, type WorkerContext } from '../workers/store.mts'
import type { NativeThread } from '../rows.mts'
import type { Actor, QueuedTurn, RunningTurn } from '../workspace-types.mts'

export interface SessionContext {
  workers: WorkerContext
  db: Database
  root: string
  botHome(id: string): string
  composer: Pick<ComposerSettings, 'member'>
  reviews: Pick<GroupReviews, 'relation' | 'takeCheckout' | 'finishDirectory' | 'directory' | 'continuationContext'>
  botDelegations: Pick<BotDelegations, 'relation' | 'verifyContinuation'>
  ensureChatDirectory(chatId: string, bot: Actor): Promise<string>
  groupDirectory(input: Parameters<typeof groupRunDirectory>[1]): ReturnType<typeof groupRunDirectory>
  leaseCheckout(path: string, signal: AbortSignal): Promise<() => void>
  verifyWorktree(input: Parameters<typeof resolveMemberWorktree>[1]): ReturnType<typeof resolveMemberWorktree>
  claimNativeTurn(chatId: string, botId: string, signal: AbortSignal): Promise<() => void>
}

// A failed preflight may already own one or both reservations. Record each as
// soon as it is acquired so every exit (including a quota wait) releases it.
export interface SessionLease {
  checkout?: {release?: () => void; leaseRoot?: string}
  releaseNative?: () => void
}

export function releaseSession({reviews}: Pick<SessionContext, 'reviews'>, id: string, lease: SessionLease) {
  lease.releaseNative?.()
  reviews.finishDirectory(id, lease.checkout)
  // A failed or cancelled child may never have claimed its inherited checkout.
  reviews.takeCheckout(id)?.()
}

function readBinding(ctx: SessionContext, {id, chatId, bot, guest, account, quotaResume}: QueuedTurn) {
  const {db} = ctx
  const side = db.get<{ parentId: string; kind: string }>(`SELECT s.parentId,c.kind FROM panel_side_chats s JOIN chats c ON c.id=s.parentId
    WHERE s.chatId=?`,chatId)
  const relation = ctx.reviews.relation(id)
  const dispatch = ctx.botDelegations.relation(id)
  const botDelegation = dispatch?.parentTaskId===id ? null : dispatch
  const botContinuation = botDelegation?.resumeTaskId === id
  if (botDelegation && (botDelegation.stopped || botDelegation.parentStatus !== 'done'))
    throw new Error('发起派工的原任务已停止。')
  const delegatedTask = relation?.childId === id
  const isolatedReview = delegatedTask && relation.mode === 'review'
  const parallelWorker = delegatedTask && Boolean(relation.workerCwd)
  const separateSession = isolatedReview || (parallelWorker && Boolean(relation.detachedSession))
  const continuation = relation?.resumeTaskId === id
  if (relation && (relation.stopped || relation.parentStatus!=='done')) throw new Error('发起委派的任务已停止。')
  let boundThread = db.get<NativeThread>('SELECT threadId,cwd,accountId FROM threads WHERE chatId=? AND botId=?', chatId, bot.id)
  let guestCwd = guest ? ctx.botHome(bot.id) : null
  // Pre-migration sessions retain their original native launch directory through its verified alias.
  if (guest && boundThread?.cwd === legacyBotFolder(ctx.root,bot.id)) guestCwd = boundThread.cwd
  if (guest && boundThread && boundThread.cwd !== guestCwd) {
    // A former group member's native session is pinned to its project checkout.
    // Keep its worktree and public transcript, and start the invited turn in the Bot's home.
    db.run('DELETE FROM threads WHERE chatId=? AND botId=?',chatId,bot.id)
    boundThread = undefined
  }
  // Only an ordinary chat may follow its provider to a different login. A Bot,
  // a dispatch or a native goal must keep the account that owns its thread.
  const previous = boundThread && boundThread.accountId !== account.id ? boundThread : undefined
  if (previous && !isolatedReview && (!bot.ordinary || !isManagedProvider(accountProvider(account.provider)) ||
      accountProvider(account.provider) !== accountProvider(bot.provider) || relation || dispatch || guest || (quotaResume && !quotaResume.switched)))
    throw new Error('原生会话与绑定账号不符。')
  const thread = separateSession && quotaResume ? {threadId:quotaResume.threadId,cwd:quotaResume.cwd,accountId:account.id}
    : separateSession || previous ? undefined : boundThread
  if (relation) {
    const recipient = ctx.composer.member(chatId,bot.id)
    if (recipient.accountId !== account.id) throw new Error('委派成员的账号已变更。')
  }
  return {side, relation, dispatch, botDelegation, botContinuation, delegatedTask, isolatedReview,
    parallelWorker, separateSession, continuation, thread, boundThread, guestCwd, previous}
}

async function reserveDirectory(ctx: SessionContext, task: QueuedTurn, binding: ReturnType<typeof readBinding>,
  lease: SessionLease, signal: AbortSignal) {
  const {db} = ctx
  const {id, chatId, bot, account, guest, permission} = task
  const {side, relation, thread, boundThread, guestCwd, isolatedReview, continuation, parallelWorker} = binding
  let {prompt} = task
  let artifact: Awaited<ReturnType<typeof workerDirectory>> | undefined
  let cwd: string, baseCommit: string | null | undefined, quoteIds: string[] | undefined, delegationReports: Map<string, string> | undefined
  if (task.managed && task.managed!=='summary') {
    const dispatch = dispatchFor(db,id)
    if (!dispatch || dispatch.role!==task.managed) throw new Error('Worker 执行记录不可用。')
    const job = verifyDispatch(ctx.workers,dispatch,task)
    if (job) {
      const spec = specsFor(jobsFor(db,job.batchId)).get(job.key)
      const resumed = task.managed==='resume' || !!spec?.reuse
      if (resumed!==!!thread || binding.previous)
        throw new Error('无法恢复 Worker 的原生会话。')
      artifact = await workerDirectory(db,ctx.root,job,signal)
      cwd = artifact.row.cwd
      if (spec?.mode==='implement' || artifact.expected)
        lease.checkout={release:await ctx.leaseCheckout(artifact.row.root,signal)}
    } else {
      cwd = answerRoute(ctx.workers,batchFor(db,dispatch.batchId)).cwd
    }
    if (thread && thread.cwd!==cwd) throw new Error('Worker 会话的工作目录已变更。')
  } else if (relation && (isolatedReview || continuation)) {
    const held = ctx.reviews.takeCheckout(id)
    if (held) lease.checkout = {release:held}
    cwd = await ctx.reviews.directory(relation)
    const tree = memberWorktree(db,chatId,relation.writerId)
    lease.checkout ??= {release:await ctx.leaseCheckout(tree?.root || relation.leaseRoot || relation.canonicalCwd,signal)}
    if (isolatedReview) {
      if (account.provider!=='codex' || permission!=='read-only') throw new Error('请使用只读 Codex 评审。')
      const base = relation.baseCommit ? '基准提交 '+relation.baseCommit+'。' : ''
      prompt = '请在当前写入者的工作目录做只读评审，包括已提交、暂存、未暂存和未跟踪的相关文件。'+base+'\n'+prompt
    } else {
      if (thread?.threadId!==relation.writerThreadId) throw new Error('无法恢复原会话。')
      const context = ctx.reviews.continuationContext(relation,prompt)
      prompt = context.prompt
      quoteIds = context.quoteIds
      delegationReports = context.reports
    }
  } else if (side?.kind === 'group') {
    const parentThread = db.get<{ cwd: string }>('SELECT cwd FROM threads WHERE chatId=? AND botId=?',side.parentId,bot.id)
    const directory = await ctx.groupDirectory({chatId:side.parentId,bot,thread:parentThread,permission,signal})
    lease.checkout = directory
    cwd = directory.cwd
    if (boundThread && boundThread.cwd !== cwd) throw new Error('群成员的工作目录已更改，请重新打开侧边聊天。')
  } else if (!guest && db.required<{ kind: string }>('SELECT kind FROM chats WHERE id=?',chatId).kind==='group') {
    const directory = await ctx.groupDirectory({chatId,bot,thread:boundThread,parallelWorker,permission,signal})
    lease.checkout = directory
    if (parallelWorker && relation && (directory.cwd !== relation.workerCwd ||
        (directory.branch ?? null) !== relation.workerBranch ||
        Boolean(directory.detachedSession) !== Boolean(relation.detachedSession)))
      throw new Error('接单成员的工作树已变更，请重新委派。')
    cwd = directory.cwd
    baseCommit = directory.baseCommit
  } else cwd = guestCwd ?? await ctx.ensureChatDirectory(chatId,bot)
  return {cwd, baseCommit, prompt, quoteIds, delegationReports, artifact}
}

export async function openSession(ctx: SessionContext, task: QueuedTurn, state: RunningTurn, lease: SessionLease) {
  const {chatId, bot, account, quotaResume, origin} = task
  const {signal} = state.controller
  signal.throwIfAborted()
  const binding = readBinding(ctx, task)
  const {relation, botDelegation, botContinuation, thread, isolatedReview, continuation, parallelWorker} = binding
  const directory = await reserveDirectory(ctx, task, binding, lease, signal)
  const {cwd, baseCommit} = directory
  signal.throwIfAborted()
  if (botContinuation && botDelegation) await ctx.botDelegations.verifyContinuation(botDelegation,thread,cwd,account.id)
  if (lease.checkout) lease.releaseNative = await ctx.claimNativeTurn(chatId,bot.id,signal)
  if (task.managed) {
    const dispatch = dispatchFor(ctx.db,task.id)
    if (!dispatch || dispatch.role!==task.managed) throw new Error('Worker 预约已过期。')
    verifyDispatch(ctx.workers,dispatch,task)
    const {artifact} = directory
    if (artifact) {
      await verifyCheckout(artifact.row,signal)
      if (artifact.expected && await artifactVersion(artifact.row,signal)!==artifact.expected)
        throw new Error('Worker 产物版本已经变化，需要重新验证。')
    } else {
      const current = batchFor(ctx.db,dispatch.batchId)
      const batch = task.managed==='answer' ? answerRoute(ctx.workers,current) : current
      if (cwd!==batch.cwd || thread?.threadId!==batch.threadId) throw new Error('无法恢复原协调会话。')
      await verifyOrigin(cwd,batch.identity)
    }
  }
  // Either queue can outlive a directory. Verify it again before starting the CLI.
  if (relation && (isolatedReview || continuation)) await ctx.reviews.directory(relation)
  if (parallelWorker && relation?.workerBranch)
    await ctx.verifyWorktree({chatId,botId:bot.id,expectedCwd:cwd,parallel:Boolean(relation.detachedSession)})
  signal.throwIfAborted()
  if (origin?.validatePermission) {
    origin.checkAccess()
    await origin.validatePermission()
    signal.throwIfAborted()
  }
  origin?.checkAccess()
  origin?.checkPermission()
  const resumeSource = quotaResume?.switched ? binding.previous : thread
  if (quotaResume && (resumeSource?.threadId!==quotaResume.threadId || cwd!==quotaResume.cwd))
    throw new Error('原生会话或工作目录已变更，无法续跑原任务。')
  state.cwd=cwd
  state.threadId=thread?.threadId
  const leaseRoot = !baseCommit && lease.checkout?.release ? lease.checkout.leaseRoot : null
  const {side, dispatch, delegatedTask, separateSession} = binding
  return {...directory, leaseRoot, side, dispatch, delegatedTask, separateSession, thread,
    ...(binding.previous && !separateSession && {previous:binding.previous}),
    botDelegation, botContinuation, isolatedReview, relation}
}

export type TurnSession = Awaited<ReturnType<typeof openSession>>
