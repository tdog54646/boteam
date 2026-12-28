import type { TaskEvent } from '../../shared/renderer-models.mts'
import type { ReplyDelta } from '../../shared/workspace-updates.mts'
import type { AgentEvent } from '../adapters/types.mts'
import { forkContextTable, goalTable } from '../agent-sessions.mts'
import { applyNativeTitle } from '../chat-titles.mts'
import type { ComposerSettings } from '../composer.mts'
import { acceptHandoff, confirmHandoffReply, handoffNotice, hasDispatch } from '../collaboration.mts'
import type { Database } from '../database.mts'
import { turnMetadata } from '../turn-sql.mts'
import { redact } from '../native.mts'
import { replyBuffer } from '../reply-buffer.mts'
import { saveAgentEntries } from '../subagents.mts'
import type { TurnAttempt, QueuedTurn } from '../workspace-types.mts'
import { dismissRequest } from './requests.mts'
import type { TurnSession } from './session.mts'

export interface ReplyContext {
  db: Database
  lifetime: AbortSignal
  composer: Pick<ComposerSettings, 'recordContext' | 'recordMetrics' | 'recordQuota'>
  notify(change?: ReplyDelta, chatId?: string): void
  event(id: string, text: string, extra?: TaskEvent): string | undefined
  associateThread(chatId: string, botId: string, accountId: string, id: string, cwd: string): void
  publishRelays(task: QueuedTurn, seq: number, segments: string | null): void
  deliverItemReply(id: string): void
}

function openStream(ctx: ReplyContext, {task, state}: TurnAttempt, failed: (error: Error) => void) {
  const {db} = ctx
  const {chatId, replyId, account, quotaResume} = task
  const {controller} = state
  const previous = quotaResume && db.get<{ text: string; segments: string | null }>('SELECT text,segments FROM messages WHERE id=?',replyId)
  return replyBuffer(previous, quotaResume, {
    commit: ({ text, segments }, first) => {
      const { changes } = db.run('UPDATE messages SET text=?,segments=? WHERE id=?', text, segments, replyId)
      // First text updates turn stats. Legacy agy subagent names also depend on the reply body.
      if (!ctx.lifetime.aborted) ctx.notify(!first && changes && account.provider !== 'antigravity'
        ? { id: replyId, chatId, text, segments } : undefined, chatId)
    },
    failed(cause: unknown) {
      if (controller.signal.aborted) return
      const writeFailure = new Error('无法保存回复，请检查工作区和可用磁盘空间。', { cause })
      failed(writeFailure)
      controller.abort(writeFailure)
      dismissRequest(state)
    },
  })
}

export function turnReply(ctx: ReplyContext, attempt: TurnAttempt, session: TurnSession) {
  const {db} = ctx
  const {task, state, started, isActive} = attempt
  const {id, chatId, replyId, messageId, account, bot, goalObjective, quotaResume} = task
  const {cwd, isolatedReview, separateSession} = session
  let writeFailure: Error | undefined
  const stream = openStream(ctx, attempt, error => { writeFailure = error })

  function emit(event: AgentEvent) {
    if (!isActive()) return
    const val = event.type !== 'text' && 'value' in event && typeof event.value === 'string' ? redact(event.value) : ''
    if (event.type === 'identity' && val.trim()) {
      if (event.key && event.key !== account.identity)
        throw new Error('原生运行身份与绑定账号不符。')
      const key = redact(event.key || '').slice(0,500)
      db.transaction(()=>{
        acceptHandoff(db,id,key)
        db.run('UPDATE tasks SET identity=?,verifiedKey=? WHERE id=?',val.slice(0,300),key,id)
      })
      state.verified = true
      if (event.skipAccountSwitch) state.skipAccountSwitch = true
    } else {
      if (!state.verified) throw new Error('原生工具尚未核验运行身份，已停止执行。')
      switch (event.type) {
        case 'session':
          if (task.managed && state.threadId && state.threadId!==val) throw new Error('Worker 未能恢复原生会话。')
          if (quotaResume && !quotaResume.switched && quotaResume.threadId!==val) throw new Error('原生工具没有恢复原会话。')
          state.threadId=val
          if (session.previous) {
            // Keep the previous association until the new login and session are confirmed.
            const previous = session.previous
            db.transaction(() => {
              if (!db.run('DELETE FROM threads WHERE chatId=? AND botId=? AND threadId=? AND accountId=? AND cwd=?',
                chatId,bot.id,previous.threadId,previous.accountId,previous.cwd).changes) throw new Error('原生会话关联已更改。')
              ctx.associateThread(chatId,bot.id,account.id,val,cwd)
              db.run('DELETE FROM context_usage WHERE chatId=? AND botId=?',chatId,bot.id)
              ctx.event(id,quotaResume?.switched ? '额度已达上限，已切换账户继续。' : '已切换到所选账户。',
                {kind:'meta',label:'account-switch',status:quotaResume?.switched ? 'limit' : 'manual'})
            })
            delete session.previous
          } else if (task.managed==='work' || task.managed==='resume') {
            db.transaction(()=>{
              if (!val || !db.run(`UPDATE worker_sessions SET threadId=? WHERE id=(
                  SELECT sessionId FROM worker_jobs WHERE activeTaskId=? AND state='running'
                ) AND (threadId IS NULL OR threadId=?)`,val,id,val).changes)
                throw new Error('Worker 原生会话发生变化。')
              ctx.associateThread(chatId,bot.id,account.id,val,cwd)
            })
          } else if (!separateSession) ctx.associateThread(chatId, bot.id, account.id, val, cwd)
          break
        case 'title':
          if (task.managed==='progress') return
          applyNativeTitle(db, chatId, messageId, bot.id, event.value)
          break
        case 'goal':
          if (goalObjective && event.value?.objective === goalObjective)
            db.run(`DELETE FROM ${goalTable(bot)} WHERE chatId=? AND botId=?`, chatId, bot.id)
          if (event.value?.status) ctx.event(id, '原生目标 · ' + event.value.status)
          break
        case 'text':
          // Progress is a scheduling turn. Keep the committed tool receipts,
          // but never stream its internal draft into the conversation.
          if (task.managed==='progress') return
          if (stream.append(event)) db.updateTurnStats(id, { ttftMs: Math.round(performance.now() - started) })
          return
        case 'tool': {
          if (event.kind === 'memoryReceipt' || event.kind === 'botContext') break
          const events = ctx.event(id, val, { ...event, segment: stream.boundary(event.kind === 'meta') })
          // Agent events also change the roster. Legacy agy names can
          // depend on message bodies and require the snapshot join.
          if (events && !event.agent && account.provider !== 'antigravity') {
            ctx.notify({ id: replyId, chatId, taskId: id, events })
            return
          }
          break
        }
        case 'agentTranscript':
          saveAgentEntries(db, id, event)
          break
        case 'context':
          if (!isolatedReview) ctx.composer.recordContext(chatId, bot.id, event.value)
          break
        case 'turnStats':
        case 'metrics':
          ctx.composer.recordMetrics(chatId, bot.id, event.value, id)
          break
        case 'quota':
          ctx.composer.recordQuota(account.id, event.value)
          break
      }
    }
    ctx.notify(undefined, chatId)
  }

  function complete(seeded: boolean) {
    if (writeFailure) throw writeFailure
    if (!state.verified) throw new Error('工具未返回可核验的运行身份。')
    if (!isActive()) return false
    // Invalidate the adapter before publishing can synchronously reenter
    // the host through an item update or completion notification.
    state.nativeActive = false
    publishReply(ctx, attempt, stream, seeded, separateSession)
    return true
  }

  return {emit, complete, flush:stream.flush, get writeFailure() { return writeFailure }}
}

// Deliver only a committed reply. A failed item update must also roll back
// the task status, group publication and native session delivery cursor.
function publishReply(ctx: ReplyContext, {task, state}: TurnAttempt, stream: ReturnType<typeof replyBuffer>,
  seeded: boolean, separateSession: boolean) {
  const {db} = ctx
  const {id, chatId, replyId, bot, dispatchIntent, channelInvitation, groupCutoff, publishReview, goalObjective} = task
  const nativeThreadId = state.threadId ?? null
  if (dispatchIntent && !hasDispatch(db,id,groupCutoff!=null))
    throw new Error('派工未送达。这一轮没有创建接单任务。请查看发起者的回复，补充说明后可以重新派发。')
  let { text, segments: savedSegments } = stream.finish()
  state.deliveryNotice ??= handoffNotice(db,id)
  // Even an accepted local result is only a partial delivery while any
  // predecessor still owes sign-off. Preserve the receipt for its parent.
  const partial=!state.deliveryNotice && db.get(`SELECT 1 FROM collaboration_turns c
    JOIN orchestration_messages m ON m.rootId=c.rootId AND m.recipient=c.actorId AND m.type='handoff'
    JOIN orchestration_handoffs h ON h.messageId=m.id JOIN orchestration_handoffs p ON p.goalId=h.goalId
    JOIN bot_items i ON i.id=p.sourceItem WHERE c.taskId=? AND c.kind IN ('handoff','return') AND i.status<>'done'`,id)
  if (partial || !state.deliveryNotice && db.get(`SELECT 1 FROM orchestration_handoff_reports WHERE sourceId=?`,id)) {
    text='已提交本环节结果，仍待原负责人核对交付条件。'
    savedSegments=null
  }
  // A requested recheck is a hand-back to the same coordinator. Publish
  // only its host status here so premature conclusions cannot relay @names.
  if (state.deliveryNotice && db.get(`SELECT 1 FROM worker_batches b JOIN orchestration_followups f ON f.batchId=b.id
      WHERE b.parentTaskId=? AND b.state='waiting' AND f.kind='decision'`,id)) {
    text='仍有可推进或待验收的任务，已请负责人继续核对。'
    savedSegments=null
  }
  else if (state.deliveryNotice) {
    text=state.deliveryNotice
    savedSegments=null
  }
  if (task.managed==='summary' && !text.trim()) throw new Error('Worker 任务已结算，协调者没有返回汇总。')
  const publish = !channelInvitation && (groupCutoff != null || publishReview) && Boolean(text.trim())
  db.transaction(() => {
    db.run('UPDATE messages SET text=?,segments=?,nativeThreadId=? WHERE id=?', text, savedSegments, publish ? nativeThreadId : null, replyId)
    db.run(turnMetadata.complete, new Date().toISOString(), id)
    if (!state.deliveryNotice) confirmHandoffReply(db,id)
    ctx.deliverItemReply(id)
    if (goalObjective)
      db.run(`DELETE FROM ${goalTable(bot)} WHERE chatId=? AND botId=?`, chatId, bot.id)
    if (seeded && nativeThreadId)
      db.run(`UPDATE ${forkContextTable(bot)} SET seedMessageId=NULL WHERE chatId=? AND botId=?`, chatId, bot.id)
    if (publish) {
      const seq = db.publishGroupMessage(chatId, replyId)
      if (groupCutoff != null && !state.deliveryNotice) ctx.publishRelays(task,seq,savedSegments)
    }
    if (groupCutoff != null && nativeThreadId && !separateSession) {
      db.run(`INSERT INTO group_delivery(chatId,botId,threadId,throughSeq) VALUES(?,?,?,?)
        ON CONFLICT(chatId,botId,threadId) DO UPDATE SET throughSeq=max(throughSeq,excluded.throughSeq)`,
        chatId, bot.id, nativeThreadId, groupCutoff)
    }
  })
}
