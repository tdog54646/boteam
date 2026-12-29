import { agentsById } from '../../shared/agent-catalog.mts'
import { addressableText, delegationLimits, resolveMentions, unknownLeadingMention } from '../../shared/member-addressing.mts'
import { localManagerProvider, managerInitialRoute } from '../../shared/initial-recipients.mts'
import { managerWorkerLimits, stagedReview, workerRequest } from '../../shared/worker-intent.mts'
import { botDispatchIntent, groupDispatchIntent } from '../../shared/bot-dispatch-intent.mts'
import { annotationMessage } from '../../shared/chat-annotations.mts'
import type { Submission } from '../../shared/chat-commands.mts'
import type { Accounts } from '../accounts.mts'
import type { AgentAdapters } from '../adapters/types.mts'
import { outstandingReport } from '../manager/transfer.mts'
import { botPolicy } from '../collaboration.mts'
import { agentActor } from '../agent-sessions.mts'
import { readAgentSettings } from '../agent-settings.mts'
import type { BotPeerGroups } from '../bot-peer-groups.mts'
import type { BotGroupPolicy } from '../bot-types.mts'
import type { Database } from '../database.mts'
import { redact } from '../native.mts'
import { chatProjectCwd } from '../projects.mts'
import type { BotRow } from '../rows.mts'
import type { MessageMetadata } from '../turn-data.mts'
import type { Actor, EnqueueOptions, QueuedTurn, ThreadEdit } from '../workspace-types.mts'

export interface RecipientContext {
  db: Database
  accounts: Pick<Accounts, 'updating' | 'adapter'>
  adapters: AgentAdapters
  botProfiles: Pick<BotGroupPolicy, 'groupMode' | 'groupRecipients'>
  peerGroups: Pick<BotPeerGroups, 'targets'>
  threadEdits: ReadonlyMap<string, ThreadEdit>
  chatBot(id: string, settings: ReturnType<typeof readAgentSettings>): BotRow
  members(ids: string[]): BotRow[]
}

export function required(value: unknown, max = 120, preserveIndent = false) {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw new Error('内容为空或超过长度限制。')
  return redact(preserveIndent ? value.trimEnd() : value.trim())
}

// Only an explicit instruction in the current user's text can authorize a
// private dispatch. Resolve it before combining annotations or attachments.
function privateDispatch(db: Database, {text, mentionedBotIds = []}: Submission,
  {sideChat, delivery, origin, itemComment, slash, goalObjective}: EnqueueOptions,
  actor: Actor | undefined, privateOwner: string | null | undefined): QueuedTurn['dispatchIntent'] {
  if (!(actor || privateOwner) || sideChat || delivery || origin || itemComment || slash || goalObjective || !text) return
  const candidates = db.all<{id: string; name: string}>('SELECT id,name FROM bots WHERE archived=0')
  const available = privateOwner ? candidates.filter(bot => bot.id !== privateOwner) : candidates
  const ownerName = actor?.name || candidates.find(bot => bot.id === privateOwner)?.name
  const intent = botDispatchIntent(required(text, 200_000), available, mentionedBotIds, ownerName)
  if (intent.error) throw new Error(intent.error)
  if (!intent.mode) return
  const selected = intent.chooseTargets ? {...intent, targetIds:available.map(bot => bot.id)} : intent
  if (!selected.targetIds.length) throw new Error('当前没有可接单的 Bot。')
  return selected
}

function managerRoster(ctx: RecipientContext, chatId: string, privateOwner: string | null | undefined,
  mode: ReturnType<RecipientContext['botProfiles']['groupMode']>) {
  if (!mode?.proactiveDelegation && !(privateOwner && botPolicy(ctx.db,privateOwner)?.proactiveDelegation)) return
  const settings = readAgentSettings(ctx.db)
  const local = ctx.db.all<{id:string;name:string;accountId:string;provider:string}>(`SELECT b.id,b.name,b.accountId,a.provider
    FROM members m JOIN bots b ON b.id=m.botId JOIN accounts a ON a.id=b.accountId
    LEFT JOIN bot_profiles p ON p.botId=b.id WHERE m.chatId=? AND b.archived=0 AND bot_paused(p.config)=0
    ORDER BY m.rowid`,chatId).filter(bot=>settings.agents[bot.provider]?.enabled!==false && agentsById[bot.provider]?.chat)
  if (!local.some(bot=>{
    const account = ctx.db.account(bot.accountId)
    return localManagerProvider(account) && !account.gateway && ctx.adapters[account.provider]?.managerTools===true
  })) return
  return [...local,...(mode ? ctx.db.all<{id:string;name:string}>(
    'SELECT id,name FROM bot_peer_group_members WHERE chatId=? ORDER BY rowid',chatId) : [])]
}

type RoomAudience = Pick<Parameters<typeof managerInitialRoute>[1], 'mode' | 'directory' | 'roster'>
function managerRecipients(ctx: RecipientContext, input: Submission, {privateOwner,mode,directory,roster,prose,limits,mentions,edit}: {
  privateOwner?: string | null
  prose: string
  limits: ReturnType<typeof delegationLimits>
  mentions: Set<string>
  edit: boolean
} & RoomAudience) {
  const {chatId,recipients=[],expectedGroupRecipients} = input
  if (!Array.isArray(recipients) || recipients.length>100 || recipients.some(id=>typeof id!=='string'))
    throw new Error('请选择成员。')
  const selected = expectedGroupRecipients !== undefined ? recipients :
    privateOwner ? [...mentions] : [...new Set([...recipients,...mentions])]
  const route = managerInitialRoute(prose,{owner:privateOwner,mode,directory,roster,excluded:limits.excluded,
    selected,bindings:[...mentions]})
  if (!edit && (route.unknown || route.tokens.some(t=>t.ambiguous)))
    throw new Error('请从成员名单中确认点名对象。')
  if (expectedGroupRecipients !== undefined && (!Array.isArray(expectedGroupRecipients) ||
      expectedGroupRecipients.length!==route.recipients.length ||
      route.recipients.some(id=>!expectedGroupRecipients.includes(id))))
    throw new Error('群聊首轮接收人已变更，请确认后重新发送。')
  if ((!edit && expectedGroupRecipients===undefined && recipients.length && route.recipients.some(id=>!recipients.includes(id))) ||
      (privateOwner && recipients.some(id=>id!==privateOwner)) ||
      (mode && mentions.size && recipients.some(id=>!mentions.has(id) && !limits.excluded.includes(id))))
    throw new Error('点名对象和接收人不一致，请重新选择。')
  const targets = edit ? recipients.filter(id=>!limits.excluded.includes(id)) : route.recipients
  if (mode && targets.some(id=>!roster.some(bot=>bot.id===id) && !mentions.has(id)))
    throw new Error('请明确选择受邀成员。')
  if (!edit) for (const id of route.tokens.flatMap(token=>token.ids)) {
    if (!limits.excluded.includes(id)) mentions.add(id)
  }
  const peerTargets = mode && targets.length ? ctx.peerGroups.targets(chatId,targets,mode) : []
  const local = targets.filter(id=>!peerTargets.some(peer=>peer.id===id))
  const settings = readAgentSettings(ctx.db)
  const bots = local.map(id=>ctx.chatBot(id,settings))
  if (limits.solo && targets.length>1) throw new Error('本轮要求单独处理，请只选择一位接收人。')
  const references = privateOwner && mentions.size ?
    [...mentions].map(id=>({id,name:ctx.chatBot(id,settings).name})) : undefined
  return {bots,peerTargets,mentions,references,limits:{...limits,managerRouting:true,worker:managerWorkerLimits(prose,input.text)},
    reference:!!references,dispatchIntent:undefined}
}

function resolveRecipients(ctx: RecipientContext, input: Submission, options: EnqueueOptions) {
  const {db} = ctx
  const {chatId, mentionedBotIds = [], attachmentIds = []} = input
  let {recipients} = input
  const {goalObjective, slash, origin, delivery, itemComment, edit} = options
  if (db.get<{ archived: number }>('SELECT archived FROM chat_organization WHERE chatId=?', chatId)?.archived)
    throw new Error('请先恢复已归档的聊天，再发送消息。')
  if (!Array.isArray(attachmentIds)) throw new Error('附件列表无效。')
  if (db.get('SELECT 1 FROM agent_terminal_chats WHERE chatId=?',chatId)) throw new Error('请在智能体终端中输入消息。')
  const chat = db.get<{ kind: string }>('SELECT kind FROM chats WHERE id=?', chatId)
  if (!chat) throw new Error('会话已不存在。')
  const session = db.get<{ provider: string }>('SELECT provider FROM agent_sessions WHERE chatId=?',chatId)
  const channel = db.get<{ botId: string }>('SELECT botId FROM channel_chats WHERE chatId=?',chatId)
  const members = new Set(db.all<{ botId: string }>('SELECT botId FROM members WHERE chatId=?',chatId).map(m => m.botId))
  const owner = channel?.botId || (chat.kind === 'direct' ? members.values().next().value : undefined)
  if (!Array.isArray(mentionedBotIds) || mentionedBotIds.length > 100 ||
      mentionedBotIds.some(id => typeof id !== 'string' || !id || id.startsWith('agent:')))
    throw new Error('请重新选择要提及的 Bot。')
  const source = !channel && !options.sideChat && !delivery && !origin && !slash && !goalObjective
  const local = source && !itemComment
  const directory = local ? db.all<{id:string;name:string}>('SELECT id,name FROM bots WHERE archived=0') : []
  if (local && chat.kind==='group')
    directory.push(...db.all<{id:string;name:string}>('SELECT id,name FROM bot_peer_group_members WHERE chatId=?',chatId))
  const privateChat = !channel && chat.kind === 'direct'
  if (privateChat && (!owner || members.size !== 1)) throw new Error('此聊天的 Bot 已不可用。')
  const privateOwner = privateChat ? owner : null
  if (options.scheduledRun) {
    const target = recipients?.[0]
    if (!target || recipients?.length!==1 || !members.has(target) || chat.kind!=='group' || channel || session ||
        !db.get(`SELECT 1 FROM schedule_runs r JOIN schedules s ON s.id=r.scheduleId
          WHERE r.id=? AND r.status='queued' AND s.groupId=? AND s.botId=? AND r.messageId IS NULL`,options.scheduledRun,chatId,target))
      throw new Error('原群或负责人已变更。')
    const bot=ctx.chatBot(target,readAgentSettings(db))
    // A schedule grants a single turn. Prompt mentions are never a new routing decision.
    return {bots:[bot],peerTargets:[],mentions:new Set<string>(),references:undefined,limits:undefined,
      reference:false,dispatchIntent:undefined,chat,owner,members,channel,session,privateOwner}
  }
  const actor = session && agentActor(db,session.provider,null,null,chatId)
  // An owner comment already has exactly one authenticated addressee.
  // Body mentions are context for that lead, never additional recipients.
  if (source && itemComment && !actor && !edit && !mentionedBotIds.length && recipients?.length===1 &&
      recipients[0]===itemComment.botId && members.has(itemComment.botId)) {
    const target=db.get<{status:string}>("SELECT status FROM bot_items WHERE id=? AND botId=? AND chatId=? AND status<>'canceled'",
      itemComment.id,itemComment.botId,chatId)
    const reportOnly=target?.status==='done' && outstandingReport(db,itemComment.id)
    const group=chat.kind==='group' ? ctx.botProfiles.groupMode(chatId) : null
    const room=managerRoster(ctx,chatId,privateOwner,group)
    if (target && (target.status!=='done' || reportOnly) && room?.some(m=>m.id===itemComment.botId)) {
      const bot=ctx.chatBot(itemComment.botId,readAgentSettings(db))
      const account=db.account(bot.accountId)
      if (localManagerProvider(account) && !account.gateway && ctx.adapters[account.provider]?.managerTools) {
        const prose=input.text?.trim()?addressableText(required(input.text,200_000,true)):''
        const candidates=db.all<{id:string;name:string}>('SELECT id,name FROM bots WHERE archived=0')
        const caps=delegationLimits(prose,candidates,group?room:[])
        return {bots:[bot],peerTargets:[],mentions:new Set<string>(),references:undefined,limits:{...caps,managerRouting:true,
          itemScope:itemComment.id,worker:managerWorkerLimits(prose,input.text),...(reportOnly && {reportOnly})},reference:false,
          dispatchIntent:undefined,chat,owner,members,channel,session,privateOwner}
      }
    }
  }
  const mode = local && chat.kind==='group' ? ctx.botProfiles.groupMode(chatId) : null
  const roster = local && managerRoster(ctx,chatId,privateOwner,mode)
  if (input.expectedGroupRecipients !== undefined && (!roster || !mode || edit))
    throw new Error('群聊首轮接收人已变更，请确认后重新发送。')
  const prose = local && input.text ? addressableText(required(input.text,200_000,!!roster)) : ''
  const limits = local ? delegationLimits(prose,directory,roster ? (mode ? roster : []) : undefined) : undefined
  const allowed = (id: string) => !limits?.excluded.includes(id)
  const mentions = new Set(mentionedBotIds.filter(allowed))
  if (roster && limits) {
    const manager = managerRecipients(ctx,input,{privateOwner,mode,directory,roster,prose,limits,mentions,edit:!!edit})
    return {...manager,chat,owner,members,channel,session,privateOwner}
  }
  const groupRoster = mode && (mode.autoRelay || mode.proactiveDelegation) ? directory.filter(m=>members.has(m.id)) : []
  const worker = limits && workerRequest(input.text || '')
  const stage = mode?.proactiveDelegation && input.text ? stagedReview(input.text,groupRoster,[...mentions],
    mode.kind==='bot' ? mode.botId : undefined) : undefined
  if (stage?.error) throw new Error(stage.error)
  if (stage?.coordinator) {
    if (worker?.disabled || limits?.blocked || !allowed(stage.reviewer) || !allowed(stage.coordinator) ||
        recipients?.some(id=>id!==stage.coordinator && id!==stage.reviewer))
      throw new Error('分阶段评审与本轮接收人或禁止联系的要求冲突。')
    ctx.chatBot(stage.reviewer,readAgentSettings(db))
    recipients = [stage.coordinator]
  }
  const groupOrder = !stage && mode?.proactiveDelegation && input.text ? groupDispatchIntent(required(input.text,200_000),
    groupRoster,[...mentions], mode.kind==='bot' ? mode.botId : undefined) : undefined
  if (!stage && !edit && (mode?.proactiveDelegation || mode?.autoRelay) && /[@＠]/u.test(prose)) {
    const tokens = resolveMentions(prose,directory,[...mentions],{allowGlued:true,everyoneMembers:groupRoster})
    if (unknownLeadingMention(prose,tokens) || tokens.some(token=>token.ambiguous))
      throw new Error('请从成员名单中确认点名对象。')
    if (!groupOrder?.coordinator && (mentions.size || recipients?.length)) {
      const selected = new Set([...(recipients ?? []),...mentions])
      if (tokens.some(token=>token.ids.length===1 && token.ids.some(id=>allowed(id) && !selected.has(id))))
        throw new Error('点名对象和接收人不一致，请重新选择。')
    }
    if (!groupOrder?.coordinator && !mentions.size && !recipients?.length) {
      const addressed = [...new Set(tokens.flatMap(token=>token.ids).filter(allowed))]
      if (addressed.some(id=>!members.has(id))) throw new Error('请明确选择受邀成员。')
      if (addressed.length) recipients = addressed
    }
  }
  if (groupOrder?.intent.error) throw new Error(groupOrder.intent.error)
  const dispatchIntent = groupOrder?.coordinator
    ? {...groupOrder.intent, targetIds:groupOrder.intent.chooseTargets
        ? [...members].filter(id=>id!==groupOrder.coordinator && allowed(id)) : groupOrder.intent.targetIds}
    : privateDispatch(db, input, options, actor, privateOwner)
  if (groupOrder?.coordinator) {
    if (!allowed(groupOrder.coordinator) || Array.isArray(recipients) && recipients.some(id=>
        id!==groupOrder.coordinator && !groupOrder.intent.targetIds.includes(id)))
      throw new Error('群派工接收人已变更，请确认后重新发送。')
    recipients = [groupOrder.coordinator]
  }
  if (dispatchIntent && (limits?.blocked || !dispatchIntent.chooseTargets && dispatchIntent.targetIds.some(id => !allowed(id))))
    throw new Error('派工对象与本轮禁止联系的要求冲突，请确认后重新发送。')
  if (dispatchIntent?.provider && !dispatchIntent.chooseTargets) {
    const settings = readAgentSettings(db)
    if (dispatchIntent.targetIds.some(id=>db.account(ctx.chatBot(id,settings).accountId).provider!==dispatchIntent.provider) ||
        groupOrder?.coordinator && dispatchIntent.mode==='review' && dispatchIntent.provider!=='codex')
      throw new Error('指定的智能体与接单成员或所选操作不匹配，请确认后重新发送。')
  }
  if (limits?.excluded.length && Array.isArray(recipients) && recipients.length && !privateOwner) {
    recipients = recipients.filter(allowed)
    if (!recipients.length && actor) recipients = [actor.id]
  }
  const turnOwner = stage?.coordinator || groupOrder?.coordinator || privateOwner || (dispatchIntent && actor?.id)
  if (turnOwner) recipients ??= [turnOwner]
  let references
  if (mentions.size) {
    if (slash || goalObjective || origin || delivery)
      throw new Error('请在普通消息中提及 Bot。')
    recipients ??= [...mentions]
    const targets = recipients
    const addressedToOwner = turnOwner && Array.isArray(targets) &&
      targets.length === 1 && targets[0] === turnOwner
    if (!addressedToOwner && (!Array.isArray(targets) ||
        [...mentions].some(id => !targets.includes(id)) || targets.some(id => !mentions.has(id))))
      throw new Error('请单独将这条消息发送给所提及的 Bot。')
    if (turnOwner && !stage && !groupOrder?.coordinator) {
      const settings = readAgentSettings(db)
      references = [...mentions].map(id => ({id,name:ctx.chatBot(id,settings).name}))
      recipients = [turnOwner]
    } else if (channel && owner && recipients.includes(owner)) throw new Error('不能在 Bot 自己的聊天中提及它。')
  }
  if (dispatchIntent && actor && !mentions.size) {
    if (!Array.isArray(recipients) || !recipients.length || !recipients.every(id => id===actor.id || dispatchIntent.targetIds.includes(id)))
      throw new Error('请重新选择本轮派工的接单人。')
    recipients = [actor.id]
  }
  let bots: Actor[]
  let peerTargets: ReturnType<BotPeerGroups['targets']> = []
  if (edit && chat.kind === 'group' && recipients?.length === 0) {
    // An originally silent group post must stay silent even after a reply mode change.
    bots = []
  } else if (actor) {
    const agentSettings = readAgentSettings(db)
    if (agentSettings.agents[actor.provider]?.enabled === false) throw new Error('请先在设置中启用该智能体。')
    if (recipients == null || (Array.isArray(recipients) && recipients.length===1 && recipients[0]===actor.id)) bots = [actor]
    else {
      if (slash || goalObjective || !Array.isArray(recipients) || !recipients.length || recipients.length>100 ||
          recipients.some(id => typeof id !== 'string' || id.startsWith('agent:')))
        throw new Error('接收人必须属于当前会话。请重新选择要提及的 Bot。')
      bots = [...new Set(recipients)].map(id => ctx.chatBot(id,agentSettings))
    }
  } else {
    if (!Array.isArray(recipients)) throw new Error('请选择成员。')
    if (chat.kind==='group' && !channel && !delivery && !origin && !slash && !goalObjective && !itemComment)
      peerTargets=ctx.peerGroups.targets(chatId,recipients,ctx.botProfiles.groupMode(chatId)).filter(peer => allowed(peer.id))
    const localRecipients=peerTargets.length ? recipients.filter(id=>!peerTargets.some(m=>m.id===id)) : recipients
    bots = ctx.botProfiles.groupRecipients(chatId,recipients)?.filter(bot => allowed(bot.id)) ??
      (peerTargets.length && !localRecipients.length ? [] : ctx.members(localRecipients))
    const agentSettings = readAgentSettings(db)
    for (const bot of bots) ctx.chatBot(bot.id,agentSettings)
  }
  if (limits?.solo && bots.length + peerTargets.length > 1)
    throw new Error('本轮要求单独处理，请只选择一位接收人。')
  const reference = !dispatchIntent && (mentions.size>0 || !!privateOwner &&
    resolveMentions(prose,directory.filter(m=>m.id!==privateOwner),[],{allowEveryone:false,allowGlued:true}).length>0)
  const policy = limits && {...limits,managerRouting:false,worker:worker && {...worker,reviewerId:stage?.reviewer}}
  return {bots, peerTargets, mentions, references, limits:policy, reference, dispatchIntent, chat, owner, members, channel, session, privateOwner}
}

function validateActions(ctx: RecipientContext, {chatId, nativeActions = {}}: Submission, {itemComment}: EnqueueOptions,
  {bots, session, members, privateOwner, mentions}: ReturnType<typeof resolveRecipients>) {
  const {db} = ctx
  if (!nativeActions || typeof nativeActions !== 'object' || Array.isArray(nativeActions) ||
      Object.keys(nativeActions).some(id => !bots.some(bot => bot.id === id)))
    throw new Error('请将所选扩展发给对应的成员。')
  const extensionIdsByBot = new Map<string, string[]>()
  for (const bot of bots) {
    if (!session && !members.has(bot.id) && (privateOwner || (!mentions.has(bot.id) && bot.id !== itemComment?.botId)))
      throw new Error('接收人必须属于当前会话。')
    if (bot.accountId && ctx.accounts.updating?.has(bot.accountId))
      throw new Error('账号正在更新，请在更新完成后重试。')
    if (ctx.threadEdits.get(chatId + '/' + bot.id)?.terminalChatId)
      throw new Error('此 Claude 会话正在终端中运行，请先退出终端再从聊天发送。')
    if (ctx.threadEdits.has(chatId + '/' + bot.id)) throw new Error('原生会话正在更新，请稍后发送。')
    const selection = nativeActions[bot.id]
    if (selection !== undefined) {
      const ids = selection?.extensionIds
      if (!Array.isArray(ids) || ids.length > 32 ||
          ids.some(id => typeof id !== 'string' || !id || id.length > 8192 || id.includes('\0')))
        throw new Error('原生扩展选择无效。')
      if (ids.length && !ctx.accounts.adapter(db.account(bot.accountId).provider).composerActions)
        throw new Error('此成员的原生工具未提供所选扩展。')
      if (new Set(ids).size !== ids.length) throw new Error('原生扩展选择重复。')
      extensionIdsByBot.set(bot.id, ids.slice())
    }
  }
  return extensionIdsByBot
}

export function messageInput(ctx: RecipientContext, input: Submission, options: EnqueueOptions) {
  const {db} = ctx
  const route = resolveRecipients(ctx, input, options)
  const extensionIdsByBot = validateActions(ctx, input, options, route)
  const {chatId, expectedProjectCwd, replyToMessageId = null, attachmentIds = [], annotations} = input
  let {text = ''} = input
  const {goalObjective, slash, first, origin, delivery, edit} = options
  const {chat, references, bots, mentions, dispatchIntent} = route
  const hasContent = attachmentIds.length || bots.length > 0 && bots.every(bot => extensionIdsByBot.get(bot.id)?.length)
  // Only the typed instruction above can select recipients or authorize a dispatch.
  const typed = text
  if (edit?.annotationSuffix) text = [text,edit.annotationSuffix.trimStart()].filter(Boolean).join('\n\n')
  if (annotations !== undefined) {
    if (slash || goalObjective || origin || delivery)
      throw new Error('请在普通消息中添加注释。')
    const indent = route.limits?.managerRouting && text.trim() ? text.slice(0,text.length-text.trimStart().length) : ''
    text = indent + annotationMessage(text, annotations)
  }
  const message = hasContent && text === '' ? '' : required(text, 200_000,route.limits?.managerRouting)
  const mentionContext = references && bots[0] && ('当前对话由 ' + JSON.stringify(bots[0].name) +
    ' 负责。本轮提及的 Bot：' + JSON.stringify(references) + '。' +
    (route.limits?.managerRouting || dispatchIntent ? '' : '本轮由你直接回答。用户问“你是谁”时，请介绍你自己。不要转问其他 Bot 或声称已派工。'))
  const dispatchInstruction = dispatchIntent && ('本轮用户已授权 ' + dispatchIntent.mode +
    '。请使用派工工具交付任务，向接单者说明目标、已有成果和交付要求。' +
    (dispatchIntent.chooseTargets ? '从工具提供的 Bot 中选择合适的接单者。' : '接单者以本轮工具名单为准。') +
    '以工具回执为准。')
  if (expectedProjectCwd !== undefined && expectedProjectCwd !== chatProjectCwd(db,chatId))
    throw new Error('聊天工作目录已在其他窗口更改，请确认后重新发送。')
  const ordinaryGroup = chat.kind === 'group' && !slash && !goalObjective
  if (replyToMessageId !== null && (!ordinaryGroup || typeof replyToMessageId !== 'string' ||
      !db.get('SELECT 1 FROM messages WHERE chatId=? AND id=? AND publishSeq IS NOT NULL', chatId, replyToMessageId)))
    throw new Error('只能引用本群已发布的文字消息，请重新选择。')
  const imageIds = edit?.imageIds ?? [...new Set((annotations || []).map(item => item.imageId).filter((id): id is string => typeof id === 'string' && id.length > 0))]
  const inputMeta = JSON.stringify({
    ...(first && {draftDigest:first.digest}),
    ...(mentions.size && {mentionedBotIds:[...mentions]}),
    ...(imageIds.length && {imageIds}),
    ...((annotations?.length || edit?.annotationSuffix) && {annotationLength:message.length - redact(route.limits?.managerRouting ? typed.trimEnd() : typed.trim()).length}),
  } satisfies MessageMetadata)
  return {...route, extensionIdsByBot, message, mentionContext, dispatchInstruction, ordinaryGroup, imageIds, inputMeta}
}
