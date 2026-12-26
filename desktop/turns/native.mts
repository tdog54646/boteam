import type { Accounts } from '../accounts.mts'
import type { AgentEmit } from '../adapters/types.mts'
import type { BotDelegations } from '../bot-delegations.mts'
import { legacyBotFolder } from '../bot-home-storage.mts'
import type { TurnSelection } from '../bot-memory-types.mts'
import type { PluginTurns } from '../plugins/turns.mts'
import type { Database } from '../database.mts'
import { turnMetadata } from '../turn-sql.mts'
import type { GroupReviews } from '../group-reviews.mts'
import type { StoredAccount } from '../rows.mts'
import type { TurnAttempt } from '../workspace-types.mts'
import { prepareBot, type BotActivity, type BotContext, type LinkedItem } from './bots.mts'
import { turnHistory } from './history.mts'
import type { TurnRequests } from './requests.mts'
import type { TurnSession } from './session.mts'

export interface NativeContext {
  root: string
  db: Database
  lifetime: AbortSignal
  attachmentDirectory: string
  accounts: Pick<Accounts, 'adapter'>
  reviews: Pick<GroupReviews, 'tool'>
  botDelegations: Pick<BotDelegations, 'tool' | 'verifyActor' | 'workerPrompt'>
  pluginTurns: Pick<PluginTurns,'open'>
  requests: Pick<TurnRequests, 'requestApproval' | 'requestAnswers'>
  protections(account: StoredAccount, permission: string): {protectedPaths?: string[]}
  event(id: string, text: string): void
}

function delegation(ctx: NativeContext, {task, state}: TurnAttempt, session: TurnSession, prompt: string) {
  const {db} = ctx
  const {id, chatId, bot, account, permission, planMode, dispatchIntent, guest, origin,
    slashCommand, goalObjective, groupCutoff, quotaResume} = task
  const {cwd, baseCommit, leaseRoot, side, relation, botDelegation, dispatch} = session
  const delegationScope = {id, chatId, bot, account, cwd, baseCommit, leaseRoot, permission, planMode,
    requireAllTargets:Boolean(dispatchIntent && !dispatchIntent.chooseTargets && dispatchIntent.targetIds.length > 1),
    signal:state.controller.signal}
  const item = bot.ordinary ? undefined : db.get<LinkedItem>(`SELECT chatItemId,
    json_extract(runSettings,'$.reviewItemWrites') AS reviewItemWrites FROM tasks WHERE id=?`,id)
  const reviewDelegation = !side && !guest && !relation && !botDelegation && !origin && !slashCommand && !goalObjective && !item?.chatItemId
    ? groupCutoff != null ? ctx.reviews.tool(delegationScope) : ctx.botDelegations.tool(delegationScope,dispatchIntent?.targetIds,dispatchIntent?.mode)
    : undefined
  if (dispatchIntent && !(quotaResume && dispatch) && (!reviewDelegation || (!dispatchIntent.chooseTargets &&
      dispatchIntent.targetIds.some(target => !reviewDelegation.members.some(member => member.id===target)))))
    throw new Error('本次派工无法开始。请确认发起智能体支持派工，接单 Bot 已启用并支持所选操作。')
  if (botDelegation) {
    ctx.botDelegations.verifyActor(botDelegation,id,chatId,bot,account.id)
    if (botDelegation.childMode) prompt = ctx.botDelegations.workerPrompt(botDelegation,prompt)
  }
  return {item, prompt, reviewDelegation}
}

interface NativeInput {
  session: TurnSession
  emit: AgentEmit
  activity: BotActivity
  quotaMemory?: TurnSelection
}

export async function runNative(ctx: NativeContext, bots: BotContext, attempt: TurnAttempt,
  {session, emit, activity, quotaMemory}: NativeInput) {
  const {db} = ctx
  const {task, state, isActive} = attempt
  const {id, chatId, bot, account, messageId, titleDescription, quotaResume, slashCommand, goalObjective,
    publishReview, permission, planMode, extensionIds, attachments} = task
  const {signal} = state.controller
  const {cwd, thread, separateSession} = session
  signal.throwIfAborted()
  const history = turnHistory(ctx, attempt, session)
  const {item, prompt, reviewDelegation} = delegation(ctx, attempt, session, history.prompt)
  const approve: Parameters<PluginTurns['open']>[1] = request=>ctx.requests.requestApproval(id,state,request)
  state.nativeActive = true
  const tool=ctx.pluginTurns.open(attempt,approve)
  try {
    // Recovery can safely replay an interrupted preflight until this point.
    db.run(turnMetadata.start,new Date().toISOString(),id)
    const input = await prepareBot(bots, attempt, session, activity, {
      item, prompt, quotaMemory, recoverSession:history.recoverSession,
    })
    // Opening a Bot's service relay may have yielded to cancel or shutdown.
    signal.throwIfAborted()
    const adapter=ctx.accounts.adapter(account.provider)
    if (tool && !adapter.pluginTools) throw new Error('当前原生工具无法确认插件已连接。')
    tool?.live()
    await adapter.run({
      ...input, reviewDelegation:tool ? undefined : reviewDelegation, account, bot, chatId, cwd,
      pluginTool:tool?.host,
      // Old Claude transcripts retain the project key derived from this Bot's original launch path.
      legacyBotCwd: account.provider === 'claude' && thread && !bot.ordinary &&
        thread.cwd === legacyBotFolder(ctx.root,bot.id) ? thread.cwd : undefined,
      threadId: thread?.threadId || null,
      prompt:quotaResume && !quotaResume.switched ? 'Continue where you left off.' : input.prompt,
      slashCommand,
      publicReview: publishReview,
      permission,
      planMode,
      extensionIds,
      goalObjective:quotaResume ? undefined : goalObjective,
      attachments,
      titleRequest: titleDescription ? () => isActive() &&
        db.get('SELECT 1 FROM chat_title_requests WHERE chatId=? AND messageId=? AND botId=?',
          chatId, messageId, bot.id) && titleDescription : undefined,
      ...ctx.protections(account, permission),
      adoptFork: history.adoptFork,
      sessionLifetime: separateSession ? undefined : ctx.lifetime,
      signal:tool?.signal ?? signal,
      emit,
      approve,
      ask: questions => ctx.requests.requestAnswers(id, state, questions),
    })
    tool?.live()
    return history.seeded
  } finally {
    tool?.close()
  }
}
