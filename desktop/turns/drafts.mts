import { createHash } from 'node:crypto'
import { agentsById } from '../../shared/agent-catalog.mts'
import type { DraftSubmission, Submission } from '../../shared/chat-commands.mts'
import { draftRequestJSON } from '../../shared/draft-request.mts'
import type { ChatDraft } from '../../shared/renderer-models.mts'
import type { Accounts } from '../accounts.mts'
import { goalTable } from '../agent-sessions.mts'
import type { ComposerSettings } from '../composer.mts'
import type { Database } from '../database.mts'
import type { StoredAccount } from '../rows.mts'
import type { Actor, EnqueueOptions, SlashInput } from '../workspace-types.mts'
import { required } from './message-input.mts'

interface DraftContext {
  db: Pick<Database, 'get' | 'account' | 'run'>
  lifetime: AbortSignal
  accounts: Pick<Accounts, 'current' | 'adapter'>
  composer: Pick<ComposerSettings, 'prepare'>
  catalogKey(account: StoredAccount): string
  members(ids: string[]): [Actor, ...Actor[]]
  resolveAgent(provider: string, draft: ChatDraft): Promise<Actor>
  prepareSlash(input: DraftSubmission, draft: ChatDraft): Promise<{
    text: string; nativeActions: Submission['nativeActions']; slash: SlashInput
  }>
  send(input: Submission, objective: string | undefined, slash: SlashInput | undefined, first: EnqueueOptions['first']): void
}

const draftIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

export function validateDraft(draft: ChatDraft) {
  if (typeof draft?.id !== 'string' || !draftIdPattern.test(draft.id)) throw new Error('无效的会话草稿。')
  if (draft.sideBotId !== undefined && (
    typeof draft.sideBotId !== 'string' || !draft.sideBotId || draft.kind !== 'direct' ||
    !Array.isArray(draft.members) || draft.members.length !== 1 || draft.members[0] !== draft.sideBotId ||
    draft.projectId != null || draft.folder != null || draft.legacyHome || draft.terminal
  )) throw new Error('Bot 聊天草稿必须使用该 Bot 的工作区和成员。')
}

function draftDigest(request: DraftSubmission) {
  return createHash('sha256').update(draftRequestJSON(request)).digest('hex')
}

// Asynchronous validation precedes the transaction. Return a synchronous
// writer so settings and paused goals commit with the first message.
async function prepareSettings(ctx: DraftContext, bots: Actor[], {draft, settings = {}, pausedGoals = {}}: DraftSubmission) {
  const {db} = ctx
  for (const values of [settings, pausedGoals]) {
    if (!values || typeof values !== 'object' || Array.isArray(values) ||
        Object.keys(values).some(id => !bots.some(bot => bot.id === id)))
      throw new Error('草稿设置必须属于所选会话成员。')
  }
  const saves: ((chatId:string) => void)[] = []
  const goals: [Actor, string][] = []
  for (const bot of bots) {
    if (Object.hasOwn(settings, bot.id)) {
      const update = settings[bot.id]
      if (!update || typeof update !== 'object' || Array.isArray(update))
        throw new Error('草稿会话设置无效。')
      if (Object.keys(update).length)
        saves.push(await ctx.composer.prepare({ ...update, chatId: undefined }, bot, draft))
    }
    if (Object.hasOwn(pausedGoals, bot.id)) {
      if (!ctx.accounts.adapter(db.account(bot.accountId).provider).threadGoal)
        throw new Error('此原生工具未提供会话目标。')
      goals.push([bot, required(pausedGoals[bot.id], 12000)])
    }
  }
  return () => {
    for (const save of saves) save(draft.id)
    for (const [actor, goal] of goals)
      db.run(`INSERT INTO ${goalTable(actor)} VALUES(?,?,?)`, draft.id, actor.id, goal)
  }
}

export async function sendDraft(ctx: DraftContext, p: DraftSubmission) {
  const {db} = ctx
  const {draft} = p
  validateDraft(draft)
  if (p.chatId != null) throw new Error('请选择草稿或已有会话。')
  const chatId = draft.id
  // The UUID identifies the draft, not the submitted content. Only an
  // identical request may recover success, even after an asynchronous check.
  const digest = draftDigest(p)
  const committed = () => {
    const row = db.get<{ digest: string }>(`SELECT CASE WHEN json_valid(inputMeta) THEN json_extract(inputMeta,'$.draftDigest') END AS digest
      FROM messages WHERE chatId=? AND id=? AND author='user'`, chatId, chatId)
    if (!row) return false
    // Older and subsequently edited messages cannot prove a matching retry.
    if (row.digest !== digest)
      throw new Error('此草稿已创建会话。本次内容未发送，请在已创建的会话中核对后重新发送。')
    return true
  }
  const result = { chatId, messageId: chatId }
  if (committed()) return result
  let bots: [Actor, ...Actor[]]
  if (draft.kind === 'agent') {
    if (!draft.provider || !agentsById[draft.provider]?.chat || draft.members?.length)
      throw new Error('请选择支持普通聊天的本机智能体。')
    bots = [await ctx.resolveAgent(draft.provider, draft)]
    if (p.recipients == null && !p.mentionedBotIds?.length) p = {...p,recipients:[bots[0].id]}
  } else bots = ctx.members(draft.members)
  if (!['direct', 'group','agent'].includes(draft.kind) || (draft.kind === 'direct' && bots.length !== 1))
    throw new Error('请选择有效的会话成员。')
  const bindings = await Promise.all(bots.map(async bot => ctx.catalogKey(await ctx.accounts.current(db.account(bot.accountId)))))
  const apply = await prepareSettings(ctx, bots, p)
  const submission = { ...p, chatId }
  let slash, objective
  if (p.goalObjective !== undefined) {
    const { recipients } = p
    const target = Array.isArray(recipients) && recipients.length === 1 &&
      bots.find(bot => bot.id === recipients[0])
    if (!target || p.slash || p.replyToMessageId || p.annotations?.length || p.attachmentIds?.length || Object.keys(p.nativeActions || {}).length)
      throw new Error('请单独向一个成员发送目标。')
    if (!ctx.accounts.adapter(db.account(target.accountId).provider).threadGoal)
      throw new Error('此原生工具未提供会话目标。')
    objective = required(p.goalObjective, 12000)
    submission.text = '目标 · ' + objective
  } else if (p.slash != null) {
    const command = await ctx.prepareSlash(p, draft)
    submission.text = command.text
    submission.nativeActions = command.nativeActions
    slash = command.slash
  }
  ctx.lifetime.throwIfAborted()
  if (committed()) return result
  if (bots.some((bot, i) => ctx.catalogKey(db.account(bot.accountId)) !== bindings[i]))
    throw new Error('账号配置已变化，请重新确认草稿设置。')
  const scope = draft.legacyHome === true && draft.kind === 'direct' ? 'home:' + bots[0].id : 'draft:' + chatId
  ctx.send(submission, objective, slash, {draft, scope, digest, apply})
  return result
}
