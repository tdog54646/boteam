import { randomUUID } from 'node:crypto'
import type { ChatCreation, Submission } from '../../shared/chat-commands.mts'
import type { AttachmentStore } from '../attachments.mts'
import type { BotPeerGroups } from '../bot-peer-groups.mts'
import type { BotItems } from '../bot-items.mts'
import { chatProjectCwd } from '../projects.mts'
import { beginChatTitle } from '../chat-titles.mts'
import type { ComposerSettings } from '../composer.mts'
import type { PluginTurns } from '../plugins/turns.mts'
import type { Database } from '../database.mts'
import { readOnlyMode, startCollaboration } from '../collaboration.mts'
import { turnMetadata } from '../turn-sql.mts'
import { redact } from '../native.mts'
import type { Actor, EnqueueOptions, EnqueuedMessage, QueuedTurn, TurnSettings } from '../workspace-types.mts'
import { messageInput, type RecipientContext } from './message-input.mts'

interface SubmissionContext extends RecipientContext {
  botProfiles: RecipientContext['botProfiles'] & {
    insertSideChat(chatId: string, botId: string): void
    items: Pick<BotItems, 'row' | 'comment'>
  }
  peerGroups: RecipientContext['peerGroups'] & Pick<BotPeerGroups, 'record'>
  attachments: Pick<AttachmentStore, 'claim'>
  composer: Pick<ComposerSettings, 'read'>
  pluginTurns: Pick<PluginTurns,'record'>
  insertChat(id: string, draft: ChatCreation): void
}

interface BatchContext {
  db: Pick<Database, 'transaction'>
  prepare(submission: Submission, options?: EnqueueOptions): ReturnType<typeof prepareMessage>
  forget(chatId: string): void
  chatBarrier(chatId: string): Promise<unknown>
  queueTask(task: QueuedTurn, after?: Promise<unknown>, independentLane?: boolean): void
  notify(): void
  wakePeers(): void
}

export function enqueueMessages(ctx: BatchContext, entries: EnqueuedMessage[]) {
  // A delegated batch must be fully durable before any worker can enter its CLI.
  const prepared = ctx.db.transaction(() => entries.map(({submission, options}) => {
    options?.before?.()
    return ctx.prepare(submission, options)
  }))
  for (const {submission} of entries) ctx.forget(submission.chatId)
  for (const {tasks, delivery, orderedChatId} of prepared) {
    // Co-invitees share one history boundary and may run concurrently.
    const after = orderedChatId ? ctx.chatBarrier(orderedChatId) : delivery?.after
    for (const task of tasks) ctx.queueTask(task, after, delivery?.independentLane)
  }
  ctx.notify()
  ctx.wakePeers()
  return prepared.map(entry => entry.messageId)
}

// The caller owns the transaction, including draft creation and attachment claims.
function storeMessage(ctx: SubmissionContext, input: Submission, options: EnqueueOptions) {
  const {db} = ctx
  const {chatId, attachmentIds = [], replyToMessageId = null, nativeActions = {}} = input
  const {goalObjective, slash, first, origin, delivery, itemComment, sideChat, edit} = options
  const messageId = edit?.messageId ?? (first ? first.draft.id : randomUUID())
  const now = edit?.createdAt ?? new Date().toISOString()
  if (first) {
    if (first.draft.sideBotId) ctx.botProfiles.insertSideChat(chatId, first.draft.sideBotId)
    else ctx.insertChat(chatId, first.draft)
    first.apply()
  }
  const {bots, peerTargets, mentions, dispatchIntent, limits, reference, chat, owner, members, channel, session,
    extensionIdsByBot, message, mentionContext, dispatchInstruction, ordinaryGroup, imageIds,
    inputMeta} = messageInput(ctx, input, options)
  const audience = JSON.stringify([...bots,...peerTargets].map(b => b.id))
  if (edit) {
    // Keep the stable attachment owner and timeline anchor while replacing the turn.
    db.run(`UPDATE messages SET text=?,createdAt=?,recipients=?,publishSeq=NULL,replyToMessageId=NULL,
      nativeThreadId=NULL,inputMeta=? WHERE chatId=? AND id=?`,message,now,audience,inputMeta,chatId,messageId)
  } else db.run(
    'INSERT INTO messages(id,chatId,author,botId,name,text,createdAt,recipients,replyToMessageId,inputMeta) VALUES(?,?,?,?,?,?,?,?,?,?)',
    messageId,
    chatId,
    delivery ? (delivery.sender ? 'bot' : 'system') : 'user',
    delivery?.sender?.id || null,
    delivery ? (delivery.systemSender || delivery.sender?.name || 'BoTeam') : origin?.senderName || '我',
    message,
    now,
    audience,
    replyToMessageId,
    inputMeta,
  )
  if (options.scheduledRun && !db.run(`UPDATE schedule_runs SET chatId=?,messageId=?
    WHERE id=? AND status='queued' AND messageId IS NULL`,chatId,messageId,options.scheduledRun).changes)
    throw new Error('定时任务已失效。')
  if (sideChat) db.run('INSERT INTO panel_side_requests(chatId,requestId,messageId) VALUES(?,?,?)',chatId,sideChat.requestId,messageId)
  origin?.onEnqueued(messageId)
  // A desktop invitation inside a channel is local to BoTeam. Only the bound
  // Bot's channel turns may enter the history used for external group replies.
  const channelInvitation = Boolean(channel && (mentions.size || itemComment))
  let groupCutoff = null
  if (ordinaryGroup) {
    groupCutoff = message && !channelInvitation ? db.publishGroupMessage(chatId, messageId) : db.groupBoundary(chatId)
  }
  if (ordinaryGroup && !channel && !delivery && !origin && !itemComment && !options.scheduledRun)
    ctx.peerGroups.record(chatId,messageId,peerTargets,message,attachmentIds.length,imageIds)
  const attached = attachmentIds.length || imageIds.length ? ctx.attachments.claim({
    chatId, reuseMessageId:edit?.messageId, draftScope: itemComment ? 'item:' + itemComment.id : first?.scope,
    homeBotId: chat.kind === 'direct' ? owner : null, messageId, ids: attachmentIds, imageIds,
    imageScope: sideChat?.parentId || first?.scope || chatId,
  }) : null
  if (first?.scope.startsWith('draft:'))
    db.run('UPDATE attachments SET scope=? WHERE scope=? AND messageId IS NULL', chatId, first.scope)
  if (first?.scope) db.run(
    'UPDATE attachments SET scope=? WHERE scope=? AND (messageId IS NULL OR messageId=?)',
    'crop:'+chatId, 'crop:'+first.scope, messageId)

  const titleDescription = bots.length > 0 && !delivery && !slash && !goalObjective && beginChatTitle(db, chatId, messageId, bots, message, attached?.attachments)
  const prompt = [sideChat?.context, mentionContext, dispatchInstruction, slash ? slash.args : message, attached?.context].filter(Boolean).join('\n\n')
  db.run(turnMetadata.touchChat, now, chatId)
  const sharedDirect = !channel && chat.kind === 'direct' && (Boolean(sideChat) || bots.some(b => !members.has(b.id)) ||
    Boolean(db.get("SELECT 1 FROM tasks WHERE chatId=? AND json_extract(runSettings,'$.guestMention')=1 LIMIT 1", chatId)))
  const local = (session || chat.kind==='direct') && !channel && !sideChat && !delivery && !origin &&
    !itemComment && !slash && !goalObjective && !input.pluginSelections && !dispatchIntent &&
    bots.length===1 && (bots[0]?.ordinary || members.has(bots[0]!.id)) &&
    !db.get('SELECT 1 FROM schedule_runs WHERE messageId=?',messageId)
  const editable = !mentions.size && !input.annotations?.length && !reference
  return {messageId, chatId, now, message, attachmentIds, nativeActions, bots, chat, members, local, editable,
    requiresPlugin:input.pluginSelections!==undefined, hasPeers:peerTargets.length>0,
    sharedDirect, channelInvitation, groupCutoff, prompt, titleDescription, attached, extensionIdsByBot,
    limits, reference, dispatchIntent, orderedChatId:(session || sharedDirect || channelInvitation) && chatId}
}

type TurnStore = Pick<SubmissionContext, 'db' | 'composer' | 'adapters'> & {items: SubmissionContext['botProfiles']['items']}

// Group relays use the member's published reply as their request. This keeps
// one room message per answer while reserving the same durable task as a post.
export function reserveTurn(db: Database, chatId: string, messageId: string, now: string, bot: Actor,
  account: QueuedTurn['account'], settings: TurnSettings, groupCutoff: number | null) {
  const id = randomUUID(), replyId = randomUUID()
  db.run(turnMetadata.reserveReply, replyId, chatId, bot.id, bot.name, now, id)
  db.run(
    `INSERT INTO tasks(id,chatId,botId,accountId,messageId,status,tool,createdAt,runSettings,groupCutoff,inherited)
    VALUES(?,?,?,?,?,'queued',?,?,?,?,0)`,
    id,
    chatId,
    bot.id,
    account.id,
    messageId,
    account.bin || account.provider,
    now,
    JSON.stringify(settings),
    groupCutoff,
  )
  return {id,replyId}
}

function storeTurn(ctx: TurnStore, stored: ReturnType<typeof storeMessage>, options: EnqueueOptions,
  bot: Actor, position: number): QueuedTurn {
  const {db} = ctx
  const {messageId, chatId, now, message, attachmentIds, nativeActions, chat, members, sharedDirect,
    channelInvitation, groupCutoff, prompt, titleDescription, attached, extensionIdsByBot, dispatchIntent} = stored
  const {goalObjective, slash, origin, delivery, itemComment, itemVersion, itemSubmission, itemAskId, itemPlain} = options
  const account = db.account(bot.accountId)
  const extensionIds = extensionIdsByBot.get(bot.id) || []
  const labels = nativeActions[bot.id]?.labels
  // Labels are for the transcript. Only catalog-validated IDs reach the native process.
  const extensionLabels = extensionIds.map((_, index) =>
    (Array.isArray(labels) && typeof labels[index] === 'string' &&
     redact(labels[index]).trim().slice(0, 160)) || '原生扩展')
  const guest = !bot.ordinary && !members.has(bot.id)
  const settings = { ...(delivery?.settings || ctx.composer.read(guest ? null : chatId, bot)),
    ...(options.scheduledRun && {scheduledGroup:true}),
    ...(stored.requiresPlugin && {requiresPlugin:true}),
    ...(guest && {guestMention:true}),
    ...(delivery?.permission && {permission:delivery.permission, planMode:false}),
    ...(origin?.permission != null && { permission: origin.permission,
      ...(ctx.adapters[account.provider]?.permissionModes?.includes('plan') && { planMode: origin.permission === 'plan' }) }),
    ...(slash && { slashCommand: slash.name }),
    ...(extensionIds.length && { extensionIds, extensionLabels }), ...(goalObjective && { goalObjective, planMode: false }) }
  const interactive = stored.local ? {settings:{...settings},cwd:chatProjectCwd(db,chatId),
    editable:stored.editable && !extensionIds.length,attachmentContext:attached?.context} : undefined
  if ((stored.limits?.readOnly || stored.limits?.reviewers?.includes(bot.id)) && !delivery) {
    const permission = readOnlyMode(ctx.adapters[account.provider]?.permissionModes)
    if (!permission) throw new Error('当前智能体无法保证只读执行。')
    settings.permission = permission
    settings.planMode = permission==='plan'
  }
  const {id,replyId} = reserveTurn(db,chatId,messageId,now,bot,account,settings,groupCutoff)
  delivery?.bind({id,replyId,messageId})
  if (itemComment) {
    if (itemVersion !== undefined && ctx.items.row(bot.id,itemComment.id).version !== itemVersion)
      throw new Error('事项已更新，请查看最新问题后再回复。')
    db.run('UPDATE tasks SET chatItemId=? WHERE id=?',itemComment.id,id)
    ctx.items.comment({botId:bot.id,itemId:itemComment.id,text:message,actor:'user',
      taskId:id,messageId,attachmentIds,submission:itemSubmission,askId:itemAskId,plain:itemPlain,requestKey:'comment:'+messageId})
  }
  return {
    interactive, scheduledGroup:!!options.scheduledRun,
    titleDescription: position === 0 ? titleDescription : null,
    id, chatId, bot: { ...bot, model: settings.model, effort: settings.effort }, sharedDirect, channelInvitation,
    account, prompt, replyId, messageId, groupCutoff, guest, dispatchIntent,
    publishReview: chat.kind === 'group' && account.provider === 'codex' && slash?.action === 'review',
    ...(stored.requiresPlugin && {requiresPlugin:true}),
    permission: settings.permission, planMode: settings.planMode,
    extensionIds, goalObjective, slashCommand: slash?.action === 'extension' ? undefined : slash?.name,
    attachments: attached?.attachments || [], origin,
  }
}

export function prepareMessage(ctx: SubmissionContext, input: Submission, options: EnqueueOptions = {}) {
  const stored = storeMessage(ctx, input, options)
  const {db, composer, adapters, botProfiles: {items}} = ctx
  const tasks = stored.bots.map((bot, position) =>
    storeTurn({db, composer, adapters, items}, stored, options, bot, position))
  const first=tasks[0]
  const managerCapable=!!first && !first.account.gatewayUrl && !first.account.gateway &&
    !!adapters[first.account.provider]?.managerTools
  startCollaboration(db,tasks,stored.limits,stored.reference,stored.hasPeers,managerCapable)
  if (stored.requiresPlugin) ctx.pluginTurns.record(input,options,tasks)
  return {messageId:stored.messageId, tasks, delivery:options.delivery, orderedChatId:stored.orderedChatId}
}
