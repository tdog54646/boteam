import { readTaskEvents } from '../../shared/timeline-data.mts'
import { isSystemAccount } from '../../shared/auth-errors.mts'
import type { AgentTask } from '../adapters/types.mts'
import { forkContextTable } from '../agent-sessions.mts'
import { directForkPrompt } from '../chat-fork.mts'
import type { Database } from '../database.mts'
import { relayPrompt } from '../group-relays.mts'
import { groupPrompt } from '../group-context.mts'
import type { TurnAttempt } from '../workspace-types.mts'
import type { TurnSession } from './session.mts'

interface HistoryContext {
  db: Database
  attachmentDirectory: string
  event(id: string, text: string): void
}

type PriorTurn = {messageId: string; botId: string}

function forkHandler(ctx: HistoryContext, {task, state, isActive}: TurnAttempt,
  {thread, relation, botContinuation}: TurnSession): AgentTask['adoptFork'] {
  const {db} = ctx
  const {id, chatId, bot, account, quotaResume, goalObjective, slashCommand, publishReview} = task
  if (quotaResume || account.provider !== 'codex' || !isSystemAccount(account) || !thread || relation ||
      botContinuation || goalObjective || slashCommand || publishReview) return
  return (parentId, childId) => {
    state.controller.signal.throwIfAborted()
    if (!isActive() || !state.verified || parentId !== thread.threadId || typeof childId !== 'string' ||
        !childId || childId.length > 512 || childId === parentId)
      throw new Error('原生会话关联不符。')
    db.transaction(() => {
      if (!db.run('UPDATE threads SET threadId=? WHERE chatId=? AND botId=? AND accountId=? AND threadId=? AND cwd=?',
        childId,chatId,bot.id,account.id,parentId,thread.cwd).changes) throw new Error('原生会话关联已更改。')
      db.run('UPDATE group_delivery SET threadId=? WHERE chatId=? AND botId=? AND threadId=?',childId,chatId,bot.id,parentId)
      ctx.event(id,'原 Codex 会话正由其他进程使用，已从原生历史创建分支并继续。')
    })
  }
}

export function turnHistory(ctx: HistoryContext, attempt: TurnAttempt, session: TurnSession) {
  const {db, attachmentDirectory} = ctx
  const {task, state, isActive} = attempt
  const {id, chatId, messageId, bot, account, guest, sharedDirect, goalObjective,
    slashCommand, quotaResume, groupCutoff, publishReview} = task
  if (task.managed) return {prompt:session.prompt,seeded:false,recoverSession:undefined,adoptFork:undefined}
  const {thread, botContinuation, quoteIds, delegationReports} = session
  let prompt = groupCutoff!=null && !session.relation ? relayPrompt(db,task) : session.prompt
  const seed = !goalObjective && !slashCommand && !publishReview && groupCutoff == null &&
    db.get<{ seedMessageId: string | null }>(`SELECT seedMessageId FROM ${forkContextTable(bot)} WHERE chatId=? AND botId=?`, chatId, bot.id)?.seedMessageId
  const priorReply = (seen?: PriorTurn) => db.get<{ id: string }>(`SELECT m.id FROM messages m JOIN tasks t ON m.taskId=t.id
    WHERE m.chatId=? AND t.status='done' AND t.botId NOT GLOB 'worker:*'
    AND CASE WHEN json_valid(t.runSettings) THEN json_type(t.runSettings,'$.workerInternal') IS NULL END
    AND m.rowid<(SELECT rowid FROM messages WHERE id=?)
    ${seen ? 'AND m.rowid>(SELECT rowid FROM messages WHERE id=?) AND m.botId<>?' : ''}
    ORDER BY m.rowid DESC LIMIT 1`,chatId,messageId,...(seen ? [seen.messageId,seen.botId] : []))?.id
  if (quotaResume?.switched) {
    const prior = db.required<{text:string;events:string}>(`SELECT m.text,t.events FROM messages m JOIN tasks t
      ON t.id=m.taskId WHERE m.id=? AND t.id=?`,task.replyId,id)
    const actions = (readTaskEvents(prior.events) ?? []).filter(e=>e.kind!=='meta').map(e=>e.text).slice(-30)
    prompt = [prompt, '上一次回复因订阅额度中断，请从中断处继续。先核实当前进度，避免重复执行已完成的操作。',
      prior.text && '已发送的回复（不要重复）\n'+prior.text.slice(-24000),
      actions.length && '之前记录的操作\n'+actions.join('\n').slice(-6000)].filter(Boolean).join('\n\n')
  }
  const requestPrompt = prompt
  const withHistory = (through: string,seen?: PriorTurn) => directForkPrompt(db,attachmentDirectory,chatId,through,requestPrompt,'此前的聊天记录（从旧到新）',{seen,guest})
  const sharesDirectHistory = (bot.ordinary || guest || sharedDirect) && groupCutoff == null && !goalObjective && !slashCommand
  const recoverSession = !quotaResume && !botContinuation && sharesDirectHistory && thread ? (newId: string) => {
    state.controller.signal.throwIfAborted()
    if (!isActive()) throw new Error('此任务已结束。')
    const through = priorReply()
    if (!through && db.get('SELECT 1 FROM chat_forks WHERE chatId=?',chatId))
      throw new Error('此原生分支的进程已退出，当前没有可用于恢复的本地聊天记录。')
    const restored = through ? withHistory(through) : requestPrompt
    if (!db.run(`UPDATE threads SET threadId=? WHERE chatId=? AND botId=? AND accountId=? AND threadId=?`,
      newId,chatId,bot.id,account.id,thread.threadId).changes) throw new Error('原生会话关联已更改。')
    ctx.event(id,through ? '已从本地聊天记录恢复上下文。' : '已重新启动本机智能体。')
    return restored
  } : undefined
  if (sharesDirectHistory) {
    // A resumed native thread already knows its own turns. Replay other participants'
    // completed exchanges since its last request, including co-invitees' replies to that request.
    const seen = thread && !seed ? db.get<PriorTurn>(`SELECT t.messageId,t.botId FROM messages m JOIN tasks t ON t.id=m.taskId
      WHERE m.chatId=? AND m.botId=? AND t.status='done' AND m.rowid<(SELECT rowid FROM messages WHERE id=?)
      AND CASE WHEN json_valid(t.runSettings) THEN json_type(t.runSettings,'$.workerInternal') IS NULL
        AND json_extract(t.runSettings,'$.slashCommand') IS NULL AND json_extract(t.runSettings,'$.goalObjective') IS NULL END
      ORDER BY m.rowid DESC LIMIT 1`,chatId,bot.id,messageId) : undefined
    const through = seed || priorReply(seen)
    if (through) prompt = withHistory(through,seen)
  } else if (seed) prompt = directForkPrompt(db, attachmentDirectory, chatId, seed, prompt)
  if (groupCutoff != null) {
    prompt = groupPrompt(db, {
      chatId, bot: { ...bot, model: bot.model || account.model }, threadId: thread?.threadId ?? null,
      cutoff: groupCutoff, messageId, prompt, quoteIds, delegationReports,
    })
  }
  return {prompt, seeded:Boolean(seed), recoverSession, adoptFork:forkHandler(ctx, attempt, session)}
}
