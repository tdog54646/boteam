import { realpath } from 'node:fs/promises'
import type { TaskEvent } from '../../shared/renderer-models.mts'
import type { AgentTask } from '../adapters/types.mts'
import type { AttachmentStore } from '../attachments.mts'
import { botPolicy, collaboration } from '../collaboration.mts'
import { type BeforeClose, botItemTool, isReadOnlyItemRun, linkedItemPrompt } from '../bot-item-tool.mts'
import type { MemoryTurn, TurnSelection } from '../bot-memory-types.mts'
import { botOwnSkills, botSkillPrompt, type BotSkill } from '../bot-own-skills.mts'
import type { BotOwnTools } from '../bot-own-tools.mts'
import type { BotProfiles } from '../bot-profiles.mts'
import { serviceCardInstructions } from '../bot-service-cards.mts'
import type { BotServices } from '../bot-services.mts'
import { ownerText } from '../bot-turn-memory.mts'
import type { BotPromptOptions } from '../bot-types.mts'
import type { ComposerSettings } from '../composer.mts'
import type { Database } from '../database.mts'
import { errorMessage } from '../errors.mts'
import { redact } from '../native.mts'
import type { QueuedTurn, TurnAttempt } from '../workspace-types.mts'
import type { TurnSession } from './session.mts'

export interface BotContext {
  db: Database
  lifetime: AbortSignal
  botProfiles: Pick<BotProfiles, 'turnMemory' | 'home' | 'runPrompt' | 'soulSetup' | 'workspaceKind' | 'items' | 'isPaused'>
  botOwnTools: Pick<BotOwnTools, 'read'>
  botServices: Pick<BotServices, 'native' | 'google' | 'webhooks' | 'cards'>
  composer: Pick<ComposerSettings, 'read'>
  attachments: Pick<AttachmentStore, 'attachBotFiles'>
  botAccount(id: string): string
  supportsPeerQuestions(provider: string): boolean
  event(id: string, text: string, extra?: TaskEvent): void
  notify(): void
  accountOperation<T>(result: Promise<T>): Promise<T>
  finishRecall(id: string, thread: string | null | undefined, turn: MemoryTurn, completed: boolean): void
}

export interface BotActivity {
  memoryTurn?: MemoryTurn
  setupHint?: string
  relay?: Awaited<ReturnType<BotServices['native']>>
}

export interface LinkedItem {
  chatItemId: string | null
  reviewItemWrites: number | null
}

const toolProviders = ['codex','claude','antigravity']

function memoryOptions(ctx: BotContext, task: QueuedTurn, session: TurnSession,
  item: LinkedItem | undefined, quotaMemory: TurnSelection | undefined) {
  const {db} = ctx
  const {id, chatId, bot, messageId, origin, guest, goalObjective, slashCommand,
    groupCutoff, quotaResume, channelInvitation, permission, planMode} = task
  const {botDelegation, relation} = session
  const memoryScope: BotPromptOptions = {allowAutomatic:false}
  let setupHint = ''
  if (!bot.ordinary && !origin && !botDelegation && !relation && !guest && !item?.chatItemId && !goalObjective &&
      !slashCommand && (!quotaResume || quotaMemory) && !channelInvitation && groupCutoff==null &&
      ctx.botProfiles.workspaceKind(chatId,bot.id)==='private' &&
      !db.get('SELECT 1 FROM channel_chats WHERE chatId=?',chatId)) {
    memoryScope.allowAutomatic=true
    memoryScope.taskId=id
    memoryScope.query=ownerText(db,chatId,messageId,bot.id)
    if (!quotaResume && memoryScope.query && !isReadOnlyItemRun({permission,planMode}))
      setupHint=ctx.botProfiles.soulSetup.instructions(bot.id,chatId,memoryScope.query)
  }
  return {memoryScope, setupHint}
}

async function itemTools(ctx: BotContext, {task, state, isActive}: TurnAttempt, session: TurnSession,
  memoryTurn: MemoryTurn, itemContext: LinkedItem | undefined, prompt: string, beforeClose?: BeforeClose,focusItem?:(id:string)=>void) {
  const {db} = ctx
  const {id, bot, chatId, account, replyId, guest, planMode, permission} = task
  const {controller} = state
  const {cwd, relation, botDelegation, delegatedTask, isolatedReview} = session
  const linkedId = itemContext?.chatItemId
  const items = ctx.botProfiles.items
  if (linkedId) {
    const item = items.get(bot.id,linkedId)
    if (item.chatId !== chatId) throw new Error('当前聊天中没有这个事项。')
    prompt = linkedItemPrompt(item,prompt,Boolean(botDelegation?.childMode || delegatedTask))
  }
  const itemCwd = await realpath(cwd)
  controller.signal.throwIfAborted()
  const policy=linkedId ? collaboration(db,id)?.policy : undefined
  const readOnly = !!policy?.reportOnly || isReadOnlyItemRun({permission,planMode})
  const ownerPrivate = !guest && !relation && !botDelegation && !linkedId &&
    ctx.botProfiles.workspaceKind(chatId,bot.id) === 'private'
  const itemTool = botItemTool(items, {beforeClose,focusItem,botId:bot.id, chatId, taskId:id, replyId,
    questions:botPolicy(db,bot.id)?.questions,
    itemScope:linkedId && policy?.itemScope===linkedId ? linkedId : undefined,
    canAccessOwnerChat:ownerPrivate ? target => ctx.botProfiles.workspaceKind(target,bot.id) === 'private' : undefined,
    attachFiles: readOnly ? undefined : (paths,record) => ctx.attachments.attachBotFiles({chatId,replyId,cwd:itemCwd},paths,record),
    readOnly:readOnly &&
      !(itemContext?.reviewItemWrites && (isolatedReview || botDelegation?.childMode === 'review')),
    verify: writing => {
      controller.signal.throwIfAborted()
      if (writing) {
        const scope=collaboration(db,id)?.policy
        if (scope?.manager && scope.readOnly) throw new Error('本次协作为只读，不能修改事项。')
      }
      if (!isActive() || !state.verified || !db.get(`SELECT 1 FROM tasks WHERE id=? AND botId=?
        AND chatId=? AND accountId=? AND verifiedKey<>'' AND status='running'`,id,bot.id,chatId,account.id))
        throw new Error('事项操作需要已核验的原生会话。')
    },
    notify: () => ctx.notify(),
  })
  if (!guest && !policy?.reportOnly) {
    const verify=()=>{
      controller.signal.throwIfAborted()
      if (!isActive() || !state.verified || ctx.botAccount(bot.id) !== account.id || !db.get(
        "SELECT 1 FROM tasks WHERE id=? AND botId=? AND chatId=? AND status='running' AND verifiedKey<>''",id,bot.id,chatId))
        throw new Error('服务操作需要已核验的原生会话。')
    }
    itemTool.companions=ctx.botServices.google.tool(bot.id,verify,controller.signal,{readOnly})
    if (ownerPrivate && !readOnly) {
      if(ctx.supportsPeerQuestions(account.provider))
        itemTool.companions.push(ctx.botServices.webhooks.tool(bot.id,verify))
      const memoryTool=ctx.botProfiles.turnMemory.tool(memoryTurn,verify)
      if (memoryTool) {
        itemTool.companions.push(memoryTool)
        itemTool.instructions += '\n' + memoryTool.instructions
      }
      itemTool.companions.push(ctx.botServices.cards.tool({id,botId:bot.id,chatId,accountId:account.id,verify}))
      itemTool.instructions += '\n' + serviceCardInstructions
    }
  }
  return {itemTool, prompt}
}

type BotInput = Pick<AgentTask, 'prompt' | 'recoverSession'> & {beforeClose?: BeforeClose; focusItem?:(id:string)=>void; item?: LinkedItem; quotaMemory?: TurnSelection; relay?: boolean}

// Only the owner's private conversation may receive automatic memory. A
// resumed thread already has its original snapshot and can reuse its picks.
export async function prepareBot(ctx: BotContext, attempt: TurnAttempt, session: TurnSession,
  activity: BotActivity, input: BotInput) {
  const {task, state} = attempt
  const {id, bot, chatId, messageId, permission, planMode, quotaResume, slashCommand, goalObjective, account, origin, guest} = task
  const {controller} = state
  const {side, thread} = session
  const {recoverSession, item, quotaMemory} = input
  let {prompt} = input
  if (bot.ordinary) return {prompt, recoverSession, ownServers:[]}
  const {memoryScope, setupHint} = memoryOptions(ctx, task, session, item, quotaMemory)
  activity.setupHint = setupHint
  let turnSkills: BotSkill[] = []
  if (ctx.botProfiles.isPaused(bot.id)) throw new Error('此 Bot 已暂停。')
  const turnMemory=ctx.botProfiles.turnMemory
  const memoryWritable=!!memoryScope.allowAutomatic && !isReadOnlyItemRun({permission,planMode}) &&
    (!quotaResume || !isReadOnlyItemRun(ctx.composer.read(chatId,bot)))
  // A plan collaboration mode alone need not restrict the native sandbox.
  const memoryTurn = activity.memoryTurn = turnMemory.begin(bot.id,chatId,messageId,memoryScope.query ?? '',memoryWritable,
    {readOnly:isReadOnlyItemRun({permission})})
  if (quotaResume) {
    if (memoryWritable) turnMemory.resume(memoryTurn,quotaMemory)
  } else {
    // Continuations reuse native history and do not send a new recall snapshot.
    memoryScope.memoryInstructions=turnMemory.instructions(memoryTurn)
    if (setupHint) prompt=setupHint+'\n\n'+prompt
    prompt = ctx.botProfiles.runPrompt(bot,side?.parentId || chatId,prompt,{...memoryScope,threadId:thread?.threadId})
  }
  const home = ctx.botProfiles.home(bot.id)
  if (!slashCommand && !goalObjective) {
    try { turnSkills = (await botOwnSkills(home)).skills }
    catch (error) { ctx.event(id,'无法加载 Bot 的本地技能：' + redact(errorMessage(error)).slice(0,240)) }
    controller.signal.throwIfAborted()
    prompt = botSkillPrompt(turnSkills,account.provider,prompt)
    if (!origin && !guest && !(item?.chatItemId && collaboration(ctx.db,id)?.policy.reportOnly) && toolProviders.includes(account.provider) && !isReadOnlyItemRun({permission,planMode})) {
      try {
        const config = ctx.botOwnTools.read(bot.id,home)
        if (config.active) activity.relay = await ctx.botServices.native(bot.id,config.servers,controller.signal)
        else ctx.event(id,'Bot 工具文件已变更，请在此 Bot 的工具设置中确认。')
      } catch (error) {
        controller.signal.throwIfAborted()
        ctx.event(id,'无法加载此 Bot 的 MCP 工具：' + redact(errorMessage(error)).slice(0,200))
      }
    }
  }
  controller.signal.throwIfAborted()
  const tools = !input.relay && !origin && !slashCommand && !goalObjective && toolProviders.includes(account.provider)
    ? await itemTools(ctx, attempt, session, memoryTurn, item, prompt, input.beforeClose,input.focusItem) : {prompt}
  return {
    ...tools, ownServers:activity.relay?.servers ?? [],
    recoverSession: recoverSession ? (newId: string) => {
      const restored = recoverSession(newId)
      const body = setupHint ? setupHint + '\n\n' + restored : restored
      return botSkillPrompt(turnSkills, account.provider, ctx.botProfiles.runPrompt(bot, side?.parentId || chatId, body, memoryScope))
    } : undefined,
  }
}

export function finishBot(ctx: BotContext, {task, state}: TurnAttempt, {memoryTurn, setupHint}: BotActivity, completed: boolean) {
  if (!memoryTurn) return
  const {id, chatId, bot} = task
  try {
    const receipt=ctx.botProfiles.turnMemory.finish(memoryTurn,completed && !ctx.lifetime.aborted)
    if (receipt) ctx.event(id,receipt,{kind:'memoryReceipt',status:memoryTurn.status,memory:memoryTurn.receipt})
  }
  catch { if (!ctx.lifetime.aborted && memoryTurn.writable) ctx.event(id,'记忆文件未能安全更新，请检查 Bot 的文件和记忆维护记录。',{kind:'memoryReceipt',status:'failed'}) }
  if (!ctx.lifetime.aborted && memoryTurn.recoveredFiles?.length)
    ctx.event(id,'未核实的文件改动已保存在应用数据目录的 bot-profile-recovery 中，请在 7 天内核对。'+memoryTurn.recoveredFiles.join('、'))
  ctx.finishRecall(id, completed ? state.threadId ?? null : undefined, memoryTurn, completed)
  if (completed && setupHint && !ctx.lifetime.aborted)
    void ctx.accountOperation(ctx.botProfiles.soulSetup.afterTurn(bot.id,chatId,id)).catch(()=>{
      if (!ctx.lifetime.aborted) ctx.event(id,'暂未生成灵魂建议，稍后可在灵魂设置中重试。')
    })
}
