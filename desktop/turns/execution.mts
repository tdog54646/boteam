import { authExpiredError, isAuthExpiredError, isSystemAccount, nativeLoginMessage } from '../../shared/auth-errors.mts'
import { isRecord } from '../../shared/guards.mts'
import type { Accounts } from '../accounts.mts'
import type { BotComposioEvents } from '../bot-composio-events.mts'
import type { BotDelegations } from '../bot-delegations.mts'
import type { TurnSelection } from '../bot-memory-types.mts'
import type { Database } from '../database.mts'
import { turnMetadata } from '../turn-sql.mts'
import type { GroupReviews } from '../group-reviews.mts'
import { redact } from '../native.mts'
import type { UsageLimitRuns } from '../usage-limit-runs.mts'
import type { QueuedTurn, RunningTurn, TurnAttempt } from '../workspace-types.mts'
import { finishBot, type BotActivity, type BotContext } from './bots.mts'
import { runNative, type NativeContext } from './native.mts'
import { turnReply, type ReplyContext } from './replies.mts'
import { dismissRequest } from './requests.mts'
import { openSession, releaseSession, type SessionContext, type SessionLease } from './session.mts'

interface PeerQuestion {groupName: string; context: string}

export interface LifecycleContext {
  db: Database
  lifetime: AbortSignal
  running: Map<string, RunningTurn>
  accounts: Pick<Accounts, 'current'>
  composioEvents: Pick<BotComposioEvents, 'answer'>
  usageLimits: Pick<UsageLimitRuns, 'claim' | 'supersede' | 'clearMemorySnapshot' | 'stop' | 'refresh'>
  reviews: Pick<GroupReviews, 'relation' | 'advance' | 'recover'>
  botDelegations: Pick<BotDelegations, 'relation' | 'advance' | 'recover'>
  answerPeer(incoming: PeerQuestion, task: QueuedTurn, signal: AbortSignal): Promise<void>
  notifyTask(id: string, status: 'completed' | 'failed'): void
  notify(change?: undefined, chatId?: string): void
}

export interface TurnServices {
  session: SessionContext
  native: NativeContext
  bots: BotContext
  replies: ReplyContext
}

function claim(ctx: LifecycleContext, task: QueuedTurn) {
  const {db} = ctx
  const {id, chatId, bot, account, quotaResume} = task
  if (ctx.lifetime.aborted) return
  const quotaClaim = quotaResume && ctx.usageLimits.claim(id,quotaResume)
  if (quotaResume ? !quotaClaim : db.get<{ status: string }>('SELECT status FROM tasks WHERE id=?', id)?.status !== 'queued') return
  const quotaMemory = quotaClaim?.memory
  const parent = ctx.botDelegations.relation(id) || ctx.reviews.relation(id)
  if (parent && parent.parentTaskId!==id && parent.parentStatus==='quota') {
    db.run("UPDATE tasks SET status='waiting_parent' WHERE id=?",id)
    return
  }
  if (!quotaResume) ctx.usageLimits.supersede(chatId,bot.id,id)
  if (ctx.lifetime.aborted) return
  const controller = new AbortController()
  const state: RunningTurn = { controller, chatId, botId:bot.id, accountId: account.id, approval: null, verified: false }
  ctx.running.set(id, state)
  const started = performance.now()
  const isActive = () => state.nativeActive === true && !ctx.lifetime.aborted &&
    !controller.signal.aborted && ctx.running.get(id) === state
  return {attempt:{task, state, started, isActive}, quotaMemory}
}

// Webhooks and peer messages have separate, restricted adapters. Never start
// a local session or expose owner tools for one of these deliveries.
async function handleRestrictedDelivery(ctx: LifecycleContext, attempt: TurnAttempt) {
  const {task, state: {controller}} = attempt
  const {db} = ctx
  const {id} = task
  let {account} = task
  controller.signal.throwIfAborted()
  if (isSystemAccount(account)) account = await ctx.accounts.current(account)
  if (account.status !== 'ready') {
    if (account.status === 'login' || account.loginState === 'signed-out') {
      throw authExpiredError(account.reason || '此账号登录已失效，请重新授权。')
    }
    throw new Error(account.reason || '此账号需要重新授权或无法隔离。')
  }
  controller.signal.throwIfAborted()
  attempt.task = {...task, account}
  const handled = await ctx.composioEvents.answer(task, account, controller.signal)
  if (handled) {
    if (handled !== 'interrupted') ctx.notifyTask(id, 'completed')
    return true
  }
  controller.signal.throwIfAborted()
  const incoming = db.get<PeerQuestion>('SELECT groupName,context FROM bot_peer_inbox WHERE taskId=?', id)
  if (!incoming) return false
  db.run(turnMetadata.start, new Date().toISOString(), id)
  await ctx.answerPeer(incoming, attempt.task, controller.signal)
  ctx.notifyTask(id, 'completed')
  return true
}

function fail(ctx: LifecycleContext, {task, state}: TurnAttempt, e: unknown, memorySnapshot: () => TurnSelection | undefined) {
  const {db} = ctx
  const {id, account} = task
  if (isRecord(e) && e.code === 'USAGE_LIMIT_REACHED' && typeof e.message === 'string' &&
      ctx.usageLimits.stop(task, state, {message:e.message, resetsAt:e.resetsAt}, memorySnapshot())) return
  const authExpired = isAuthExpiredError(e) ? 1 : 0
  const message = authExpired && isSystemAccount(account) ? nativeLoginMessage(account.provider) :
    redact(isRecord(e) && typeof e.message === 'string' && e.message || '原生工具执行失败。').slice(0, 1200)
  const { changes } = db.run(`UPDATE tasks SET status='failed',approval=NULL,error=?,authExpired=?,completedAt=?
    WHERE id=? AND status IN ('queued','running','approval')`, message, authExpired, new Date().toISOString(), id)
  if (changes) ctx.notifyTask(id, 'failed')
}

function advance(ctx: LifecycleContext, {id, quotaResume, chatId}: QueuedTurn) {
  if (ctx.lifetime.aborted) return
  const {db} = ctx
  if (quotaResume && db.get("SELECT 1 FROM tasks WHERE id=? AND status='done'",id)) {
    ctx.reviews.recover(id)
    ctx.botDelegations.recover(id)
  }
  ctx.reviews.advance(id)
  ctx.botDelegations.advance(id)
  ctx.usageLimits.refresh()
  ctx.notify(undefined, chatId)
}

export async function executeTurn(ctx: LifecycleContext, services: TurnServices, task: QueuedTurn) {
  const claimed = claim(ctx, task)
  if (!claimed) return
  const {attempt, quotaMemory} = claimed
  const {state} = attempt
  const {db} = ctx
  const {id} = task
  const {session, native, bots, replies} = services
  const lease: SessionLease = {}
  const activity: BotActivity = {}
  let reply: ReturnType<typeof turnReply> | undefined
  let completed = false
  try {
    // Superseding an older quota wait can notify a listener that cancels
    // this turn. Only its original queued state can authorize a start.
    const started = db.transaction(() => {
      const {changes} = db.run(turnMetadata.claim,
        id, task.quotaResume ? 'quota' : 'queued')
      if (changes && quotaMemory) ctx.usageLimits.clearMemorySnapshot(id)
      return changes
    })
    if (!started) return
    ctx.notify(undefined, task.chatId)
    if (await handleRestrictedDelivery(ctx, attempt)) return
    const binding = await openSession(session, attempt.task, state, lease)
    reply = turnReply(replies, attempt, binding)
    const seeded = await runNative(native, bots, attempt, {session:binding, emit:reply.emit, activity, quotaMemory})
    completed = reply.complete(seeded)
    if (completed) ctx.notifyTask(id, 'completed')
  } catch (error) {
    state.nativeActive = false
    if (!ctx.lifetime.aborted && (!state.controller.signal.aborted || reply?.writeFailure)) {
      fail(ctx, attempt, reply?.writeFailure || error, () => bots.botProfiles.turnMemory.snapshot(activity.memoryTurn))
    }
  } finally {
    reply?.flush()
    dismissRequest(state)
    try {
      finishBot(bots, attempt, activity, completed)
    } finally {
      ctx.running.delete(id)
      try { activity.relay?.close?.() }
      finally { releaseSession(session, id, lease) }
    }
    advance(ctx, task)
  }
}
