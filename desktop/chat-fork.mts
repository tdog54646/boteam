import { prepare } from './sqlite.mts'
import type { AgentAdapter, AgentScope } from './adapters/types.mts'
import type { Database } from './database.mts'
import type { ChatParticipants, WorkspaceResources } from './workspace-resources.mts'
import type { Actor } from './workspace-types.mts'
import type { ChatActivity } from './chat-management.mts'
import type { Accounts } from './accounts.mts'
import type { BotProfiles } from './bot-profiles.mts'
import type { ChatRow } from './rows.mts'
import { composerTable, forkContextTable } from './agent-sessions.mts'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { createChatWorktrees } from './chat-worktrees.mts'
import { inheritProject } from './projects.mts'
import { requireSettledBotDelegations } from './chat-management.mts'

type ForkContext = ChatActivity & ChatParticipants & Pick<WorkspaceResources, 'root' | 'lifetime' | 'notify' | 'adapters'> & {
  accounts: Pick<Accounts, 'updating'>
  botProfiles: Pick<BotProfiles, 'groupMode' | 'editGroup'>
  ensureChatDirectory(chatId: string, bot: Actor): Promise<string>
  addMembers(chatId: string, bots: Actor[], sourceChatId?: string): void
  nativeScope(input: {chatId: string; botId: string}): Promise<AgentScope>
  associateThread(chatId: string, botId: string, accountId: string, id: string, cwd: string): void
}

function historicalCutoff(db: Database, chatId: string, throughMessageId?: string) {
  if (throughMessageId === undefined) return null
  const reply = typeof throughMessageId === 'string' && db.get<{ position: number; atPosition: number; arrival: number }>(`SELECT position,atPosition,arrival FROM message_timeline
    WHERE id=? AND chatId=? AND author='bot'`, throughMessageId, chatId)
  if (!reply) throw new Error('找不到所选聊天中的这条回复。')
  const cutoff = [reply.position,reply.atPosition,reply.arrival]
  const later = db.get('SELECT 1 FROM message_timeline WHERE chatId=? AND (position,atPosition,arrival)>(?,?,?) LIMIT 1',chatId,...cutoff)
  return later ? cutoff : null
}

type NativeFork = Awaited<ReturnType<NonNullable<AgentAdapter['forkChat']>>> & { sourceId: string }

function copyTimeline(db: Database, sourceId: string, chatId: string, nativeForks: Map<string, NativeFork>, cutoff: number[] | null) {
  const messages = db.all<{ id: string; botId: string | null; taskId: string | null; replyToMessageId: string | null; nativeThreadId: string | null }>(`SELECT id,botId,taskId,replyToMessageId,nativeThreadId FROM message_timeline
    WHERE chatId=? ${cutoff ? 'AND (position,atPosition,arrival)<=(?,?,?)' : ''}
    ORDER BY position,atPosition,arrival`,sourceId,...(cutoff || []))
  // Several group replies can share a request. Omit only tasks whose reply or
  // request is beyond the boundary, keeping legacy tasks without a reply row.
  const tasks = cutoff === null
    ? db.all<{ id: string; messageId: string }>('SELECT id,messageId FROM tasks WHERE chatId=? ORDER BY rowid', sourceId)
    : db.all<{ id: string; messageId: string }>(`SELECT t.id,t.messageId FROM tasks t JOIN message_timeline request ON request.id=t.messageId
        WHERE t.chatId=? AND (request.position,request.atPosition,request.arrival)<=(?,?,?) AND t.id NOT IN (
          SELECT taskId FROM message_timeline WHERE chatId=? AND (position,atPosition,arrival)>(?,?,?) AND taskId IS NOT NULL)
        ORDER BY t.rowid`,sourceId,...cutoff,sourceId,...cutoff)
  const messageIds = new Map(messages.map(m => [m.id, randomUUID()]))
  const taskIds = new Map(tasks.map(t => [t.id, randomUUID()]))
  const copyMessage = db.db.prepare(`INSERT INTO messages
    (id,chatId,botId,author,name,text,createdAt,recipients,taskId,publishSeq,nativeThreadId,segments,inputMeta,terminalParts)
    SELECT ?,?,botId,author,name,text,createdAt,recipients,?,publishSeq,?,segments,inputMeta,
      CASE WHEN terminalParts IS NOT NULL THEN '[]' END FROM messages WHERE id=?`)
  const linkAttachments = db.db.prepare(`INSERT INTO fork_attachments(messageId,attachmentId)
    SELECT ?,attachmentId FROM message_attachments WHERE messageId=?`)
  for (const m of messages) {
    const id = messageIds.get(m.id)!
    const branch = m.botId && nativeForks.get(m.botId)
    const nativeId = branch && m.nativeThreadId === branch.sourceId ? branch.threadId : null
    copyMessage.run(id, chatId, m.taskId ? taskIds.get(m.taskId) ?? null : null, nativeId, m.id)
    linkAttachments.run(id, m.id)
  }
  const linkQuote = db.db.prepare('UPDATE messages SET replyToMessageId=? WHERE id=?')
  for (const m of messages) {
    const target = m.replyToMessageId && messageIds.get(m.replyToMessageId)
    if (target) linkQuote.run(target, messageIds.get(m.id)!)
  }
  const copyTask = db.db.prepare(`INSERT INTO tasks
    (id,chatId,botId,accountId,messageId,status,tool,identity,error,events,approval,createdAt,verifiedKey,runSettings,groupCutoff,startedAt,completedAt,authExpired,totalTokens,turnStats,inherited)
    SELECT ?,?,botId,accountId,?,status,tool,identity,error,events,NULL,createdAt,verifiedKey,runSettings,groupCutoff,startedAt,completedAt,authExpired,totalTokens,turnStats,1
    FROM tasks WHERE id=?`)
  const copyAgentEntries = db.db.prepare(`INSERT INTO subagent_entries(taskId,agentId,entryId,role,text,meta)
    SELECT ?,agentId,entryId,role,text,meta FROM subagent_entries WHERE taskId=? ORDER BY rowid`)
  for (const t of tasks) {
    const taskId = taskIds.get(t.id)!
    const request = messageIds.get(t.messageId)
    if (!request) throw new Error('找不到分支任务对应的消息。')
    copyTask.run(taskId, chatId, request, t.id)
    copyAgentEntries.run(taskId, t.id)
  }
  const last = messages.at(-1)
  return { messageIds, lastMessage: last ? messageIds.get(last.id) ?? null : null }
}

export async function forkConversation(workspace: ForkContext, sourceId: string, { newWorktree = false, throughMessageId }: {newWorktree?: boolean; throughMessageId?: string} = {}) {
  const { db, threadEdits, lanes } = workspace
  const source = typeof sourceId === 'string' && db.get<ChatRow>('SELECT * FROM chats WHERE id=?', sourceId)
  if (!source) throw new Error('原会话不存在。')
  if (db.get('SELECT 1 FROM agent_terminal_chats WHERE chatId=?', sourceId))
    throw new Error('请在智能体的原生终端中管理会话历史。')
  requireSettledBotDelegations(workspace,[sourceId])
  const cutoff = historicalCutoff(db, sourceId, throughMessageId)
  const members = workspace.conversationActors(sourceId)
  const [first] = members
  if (!first && source.kind === 'agent') throw new Error('找不到原会话的智能体。')
  const actors = members.map(bot => ({ key: sourceId + '/' + bot.id, bot }))
  if (actors.some(({ key }) => threadEdits.has(key)) || [...lanes.keys()].some(key => key.startsWith(sourceId + '/')))
    throw new Error('此会话正在处理任务，请稍后创建分支。')
  if (members.some(bot => bot.accountId && workspace.accounts.updating.has(bot.accountId))) throw new Error('账号正在更新，请稍后创建分支。')

  const chatId = randomUUID()
  const nativeForks = new Map<string, NativeFork>()
  let worktrees: Awaited<ReturnType<typeof createChatWorktrees>> | undefined
  const nativeHistoryOnly = source.kind !== 'group' &&
    !db.get('SELECT 1 FROM messages WHERE chatId=? LIMIT 1', sourceId)
  for (const { key, bot } of actors) threadEdits.set(key, { chatId: sourceId, botId: bot.id, accountId: bot.accountId })
  try {
    if (newWorktree) worktrees = await createChatWorktrees(workspace, sourceId, members)
    // Native forks inherit a whole session. An earlier reply must start a
    // fresh session with just the copied transcript.
    for (const bot of cutoff === null ? members : []) {
      const thread = db.get<{ threadId: string }>('SELECT threadId FROM threads WHERE chatId=? AND botId=?', sourceId, bot.id)
      if (!thread) continue
      const adapter = bot.archived ? undefined : workspace.adapters[db.account(bot.accountId).provider]
      if (!adapter?.forkChat) {
        if (nativeHistoryOnly) throw new Error('此会话的历史只保存在原生线程中，请恢复该成员的原生分支功能。')
        continue
      }
      const scope = await workspace.nativeScope({ chatId: sourceId, botId: bot.id })
      const branch = await adapter.forkChat(scope, { destinationChatId: chatId,
        ...(worktrees && { destinationCwd: worktrees.directories.get(bot.id) }) })
      nativeForks.set(bot.id, { ...branch, sourceId: thread.threadId })
      if (!branch?.threadId || branch.threadId === thread.threadId) throw new Error('原生工具未返回独立的分支线程。')
    }
    workspace.lifetime.signal.throwIfAborted()
    db.transaction(() => {
      db.run('INSERT INTO chats VALUES(?,?,?,?)', chatId, source.kind, source.name + ' · 分支', new Date().toISOString())
      workspace.addMembers(chatId, members, sourceId)
      // Inherit collaboration choices without inheriting a broadcast or Bot workspaces.
      const mode = source.kind === 'group' && workspace.botProfiles.groupMode(sourceId)
      if (mode) {
        const {proactiveDelegation,autoRelay,workerConcurrency,allMentions} = mode
        workspace.botProfiles.editGroup({id:chatId, replyMode:{kind:'mentions',proactiveDelegation,autoRelay,workerConcurrency,allMentions}})
      }
      db.run('INSERT INTO chat_forks VALUES(?,?)', chatId, sourceId)
      inheritProject(db, sourceId, chatId, first ? worktrees?.directories.get(first.id) : undefined)
      const settings = source.kind === 'agent' && first ? composerTable(first) : 'composer_settings'
      db.run(`INSERT INTO ${settings}(chatId,botId,model,effort,permission,planMode)
        SELECT ?,botId,model,effort,permission,planMode FROM ${settings} WHERE chatId=?`, chatId, sourceId)
      const { messageIds, lastMessage } = copyTimeline(db, sourceId, chatId, nativeForks, cutoff)
      for (const bot of members) {
        const cwd = worktrees?.directories.get(bot.id) || workspace.chatDirectory(sourceId, bot)
        const branch = nativeForks.get(bot.id)
        const inheritedSeed = db.get<{ seedMessageId: string | null }>(`SELECT seedMessageId FROM ${forkContextTable(bot)} WHERE chatId=? AND botId=?`,
          sourceId, bot.id)?.seedMessageId
        const seed = branch ? (inheritedSeed && messageIds.get(inheritedSeed)) ?? null : lastMessage
        db.run(`INSERT INTO ${forkContextTable(bot)}(chatId,botId,cwd,seedMessageId) VALUES(?,?,?,?)`,
          chatId, bot.id, cwd, source.kind !== 'group' ? seed : null)
        if (!branch) continue
        db.retainNativeAttachments(sourceId, chatId, bot.id)
        if (!bot.accountId) throw new Error('原会话账号已移除。')
        workspace.associateThread(chatId, bot.id, bot.accountId, branch.threadId, cwd)
        db.run(`INSERT INTO group_delivery(chatId,botId,threadId,throughSeq)
          SELECT ?,botId,?,throughSeq FROM group_delivery WHERE chatId=? AND botId=? AND threadId=?`,
          chatId, branch.threadId, sourceId, bot.id, branch.sourceId)
      }
    })
  } catch (error) {
    await Promise.allSettled([...nativeForks.values()].map(async branch => branch.discard?.()))
    await worktrees?.discard()
    throw error
  } finally {
    for (const { key } of actors) threadEdits.delete(key)
  }
  workspace.notify()
  return chatId
}

// Providers without a native fork start a fresh session. Supply the frozen
// direct-chat transcript on its first ordinary turn, bounded like group history.
// Group members already receive their own budgeted public history via groupPrompt.
export function directForkPrompt(db: Database, attachmentsDirectory: string, chatId: string, throughId: string, prompt: string, heading = '分支建立前的聊天记录（从旧到新）', {seen, guest}: {seen?: {messageId:string; botId:string}; guest?: boolean} = {}) {
  const budget = 24_000
  const rows = prepare<{id:string; name:string; text:string; clipped:number}>(db.db, `WITH completed AS MATERIALIZED (
    SELECT id,messageId FROM tasks WHERE chatId=? AND status='done'
    AND botId NOT GLOB 'worker:*'
    AND CASE WHEN json_valid(runSettings) THEN json_type(runSettings,'$.workerInternal') IS NULL END
    ${guest ? "AND json_extract(runSettings,'$.slashCommand') IS NULL AND json_extract(runSettings,'$.goalObjective') IS NULL" : ''})
    SELECT m.id,m.name,substr(m.text,-?) AS text,length(m.text)>? AS clipped
    FROM message_timeline m WHERE m.chatId=? AND (m.position,m.atPosition,m.arrival)<=
      (SELECT position,atPosition,arrival FROM message_timeline WHERE id=? AND chatId=?)
    ${seen ? 'AND (m.position,m.atPosition,m.arrival)>(SELECT position,atPosition,arrival FROM message_timeline WHERE id=?) AND m.botId IS NOT ?' : ''}
    AND (m.terminalParts IS NOT NULL OR m.id IN (SELECT messageId FROM completed) OR m.taskId IN (SELECT id FROM completed))
    ORDER BY m.position DESC,m.atPosition DESC,m.arrival DESC`)
  const files = prepare<{id:string; name:string}>(db.db, `SELECT a.id,a.name FROM message_attachments ma JOIN attachments a ON a.id=ma.attachmentId
    WHERE ma.messageId=? ORDER BY a.rowid`)
  const blocks = []
  let remaining = budget, omitted = false
  for (const m of rows.iterate(chatId, budget, budget, chatId, throughId, chatId, ...(seen ? [seen.messageId,seen.botId] : []))) {
    const paths = files.all(m.id).map(file => join(attachmentsDirectory, file.id, file.name))
    if (!m.text && !paths.length) continue
    const header = m.name + (paths.length ? '（附件：' + paths.join('、') + '）' : '') + '\n'
    const available = remaining - Buffer.byteLength(header) - 2
    if (available < 8) { omitted = true; break }
    const bytes = Buffer.from(m.text)
    if (m.clipped || bytes.length > available) {
      let start = Math.max(0, bytes.length - available + 3)
      while (((bytes[start] ?? 0) & 0xc0) === 0x80) start++
      blocks.push(header + '…' + bytes.toString('utf8', start))
      omitted = true
      break
    }
    blocks.push(header + m.text)
    remaining = available - bytes.length
  }
  if (!blocks.length && !omitted) return prompt
  return heading + '\n' + (omitted ? '部分早期内容已省略。\n' : '') +
    blocks.reverse().join('\n\n') + '\n\n当前请求\n' + prompt
}
