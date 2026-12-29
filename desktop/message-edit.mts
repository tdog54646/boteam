import type { TimelineRow, StagedMessage } from './rows.mts'
import { readRecipients } from '../shared/timeline-data.mts'
import { readMessageMetadata, readTaskSettings, type MessageMetadata } from './turn-data.mts'
import type { Task } from '../shared/renderer-models.mts'
import type { EditMessage, NativeAction } from '../shared/chat-commands.mts'
import type { ChatParticipants, WorkspaceResources, MessageQueue } from './workspace-resources.mts'
import type { ChatActivity } from './chat-management.mts'
import type { AttachmentStore } from './attachments.mts'
import { forkContextTable } from './agent-sessions.mts'
import { closeChatAcpSessions } from './adapters/acp-session-pool.mts'
import { releaseMessageAttachments, requireIdleChats } from './chat-management.mts'

type EditContext = ChatActivity & ChatParticipants & Pick<WorkspaceResources, 'lifetime'> &
  Pick<MessageQueue, 'enqueueMessage'> & {
    attachments: Pick<AttachmentStore, 'discardSnapshots'>
    schedules: {canResume(id: string, options: {editing: boolean}): boolean}
  }

type Editable = TimelineRow & {kind: string}

function specialTask({chatItemId, runSettings}: Pick<Task,'chatItemId' | 'runSettings'>) {
  return chatItemId || runSettings === null || runSettings.scheduledGroup || runSettings.requiresPlugin || runSettings.slashCommand || runSettings.goalObjective
}

// Older desktops stored the formatted selections directly in the message.
// New messages have an exact boundary, even if the user types a similar heading.
function annotationSuffix(text: string, meta: MessageMetadata | null) {
  if (meta) return meta.annotationLength ? text.slice(-meta.annotationLength) : ''
  const legacy = /(?:^|\n\n)所选(?:文本|内容)\n\n1\. [^\n]+\n(?:> |截图 1 · 左上 \()/u.exec(text)
  return legacy ? text.slice(legacy.index) : ''
}

export function attachEditState(state: { tasks: Task[]; messages: StagedMessage[] }) {
  const special = new Set(state.tasks.filter(specialTask).map(task => task.messageId))
  for (const m of state.messages) {
    const {inputMeta, terminalInput} = m
    delete m.inputMeta
    delete m.terminalInput
    if (m.author !== 'user') continue
    if (terminalInput || special.has(m.id)) m.editable = false
    // Invalid optional metadata in an imported chat must not block the whole snapshot.
    const meta = readMessageMetadata(inputMeta, m.text.length)
    if (meta === undefined) { m.editable = false; continue }
    if (m.id === m.chatId && typeof meta?.draftDigest === 'string' && /^[a-f0-9]{64}$/.test(meta.draftDigest))
      m.draftDigest = meta.draftDigest
    const suffix = annotationSuffix(m.text, meta)
    if (suffix) m.annotationSuffix = suffix
  }
}

// Called inside the same transaction as prepareMessage. Never touch files or
// live provider sessions until both the rewind and the replacement have committed.
function rewind(ws: EditContext, original: Editable, later: Pick<TimelineRow, 'id' | 'taskId'>[]) {
  const {db} = ws
  const {chatId, id, kind, position, atPosition, arrival} = original
  const discarded = later.map(m => m.id)
  const requests = JSON.stringify([id,...discarded])
  if (db.get('SELECT 1 FROM bot_peer_group_asks WHERE messageId IN (SELECT value FROM json_each(?)) LIMIT 1',requests))
    throw new Error('后续对话包含已投递到其他电脑的消息，无法在原聊天中重答。')
  // A Bot's comment belongs to its reply but can cite any upload in this chat.
  // Only later messages lose their files. The edited message keeps its uploads.
  if (db.get(`SELECT 1 FROM message_attachments a WHERE a.messageId IN (SELECT value FROM json_each(?))
      AND a.attachmentId IN (
        SELECT ref.value FROM bot_items i JOIN bot_item_events e ON e.itemId=i.id
        JOIN json_each(e.attachmentIds) ref WHERE i.chatId=?
      ) LIMIT 1`,JSON.stringify(discarded),chatId))
    throw new Error('后续对话包含事项正在使用的附件，无法移除。')

  // All participants must forget the removed turns, including group members
  // who are not replying this time. Preserve their actual working directories.
  const seed = kind === 'group' ? null : db.get<{ id: string }>(`SELECT id FROM message_timeline WHERE chatId=?
    AND (position,atPosition,arrival)<(?,?,?) ORDER BY position DESC,atPosition DESC,arrival DESC LIMIT 1`,
    chatId,position,atPosition,arrival)?.id ?? null
  for (const table of ['fork_member_context','agent_fork_context'])
    db.run('UPDATE '+table+' SET seedMessageId=NULL WHERE chatId=?',chatId)
  for (const actor of ws.conversationActors(chatId)) {
    if (!seed && !db.get('SELECT 1 FROM threads WHERE chatId=? AND botId=?',chatId,actor.id)) continue
    db.run(`INSERT INTO ${forkContextTable(actor)}(chatId,botId,cwd,seedMessageId) VALUES(?,?,?,?)
      ON CONFLICT DO UPDATE SET cwd=excluded.cwd,seedMessageId=excluded.seedMessageId`,
      chatId,actor.id,ws.chatDirectory(chatId,actor),seed)
  }
  for (const table of ['threads','group_delivery','context_usage','pending_chat_goals','agent_pending_goals'])
    db.run('DELETE FROM '+table+' WHERE chatId=?',chatId)
  db.run(`UPDATE usage_limit_runs SET autoCanceled=1 WHERE taskId IN
    (SELECT id FROM tasks WHERE chatId=? AND status='quota')`,chatId)
  db.run('DELETE FROM bot_peer_group_posts WHERE messageId=?',id)
  db.run('UPDATE chat_title_requests SET messageId=NULL,botId=NULL WHERE chatId=? AND messageId IN (SELECT value FROM json_each(?))',chatId,requests)
  const taskIds = JSON.stringify(later.map(m => m.taskId).filter(Boolean))
  const removedTasks = `chatId=? AND (messageId IN (SELECT value FROM json_each(?)) OR id IN (SELECT value FROM json_each(?)))`
  // SET NULL on a deleted continuation would otherwise make it eligible for recovery.
  db.run(`UPDATE bot_delegations SET stopped=1 WHERE resumeTaskId IN (SELECT id FROM tasks WHERE ${removedTasks})`,chatId,requests,taskIds)
  db.run('DELETE FROM tasks WHERE '+removedTasks,chatId,requests,taskIds)
  const unlinked = releaseMessageAttachments(db,discarded)
  db.run('DELETE FROM messages WHERE chatId=? AND id IN (SELECT value FROM json_each(?))',chatId,JSON.stringify(discarded))
  return unlinked
}

export async function editMessage(ws: EditContext, {chatId,messageId,text,expectedCreatedAt,expectedLastMessageId,expectedLastCreatedAt}: EditMessage) {
  const {db} = ws
  if (typeof chatId !== 'string' || typeof messageId !== 'string' || typeof text !== 'string' || text.length > 200_000)
    throw new Error('要编辑的消息无效。')
  requireIdleChats(ws,[chatId],{includeWorkers:true})
  const original = db.get<Editable>(`SELECT m.*,c.kind FROM message_timeline m JOIN chats c ON c.id=m.chatId
    WHERE m.chatId=? AND m.id=? AND m.author='user' AND m.name IN ('我','') AND m.terminalParts IS NULL
    AND NOT EXISTS(SELECT 1 FROM channel_chats WHERE chatId=c.id)
    AND NOT EXISTS(SELECT 1 FROM panel_side_chats WHERE chatId=c.id)
    AND NOT EXISTS(SELECT 1 FROM agent_terminal_chats WHERE chatId=c.id)`,chatId,messageId)
  const tasks = db.all<{ botId: string; chatItemId: string | null; runSettings: string }>('SELECT botId,chatItemId,runSettings FROM tasks WHERE chatId=? AND messageId=?',chatId,messageId)
    .map(t => ({...t,runSettings:readTaskSettings(t.runSettings)}))
  if (!original || tasks.some(specialTask)) throw new Error('只能编辑自己发送的普通聊天消息。')
  if (!ws.schedules.canResume(messageId, { editing: true }))
    throw new Error('此定时任务已有其他轮次正在运行，请在结束后再编辑。')
  const later = db.all<{ id: string; taskId: string | null; createdAt: string }>(`SELECT id,taskId,createdAt FROM message_timeline WHERE chatId=? AND (position,atPosition,arrival)>(?,?,?)
    ORDER BY position,atPosition,arrival`,chatId,original.position,original.atPosition,original.arrival)
  const last = later.at(-1) ?? original
  if (original.createdAt !== expectedCreatedAt || last.id !== expectedLastMessageId ||
      last.createdAt !== expectedLastCreatedAt)
    throw new Error('对话已更新，请重新查看后再编辑。')

  // Resolve all recipients, extensions and file ownership from the original
  // turn. The renderer can only replace the typed portion of the message.
  const recipients = readRecipients(original.recipients)
  const meta = readMessageMetadata(original.inputMeta, original.text.length)
  if (!recipients || meta === undefined) throw new Error('原消息的接收人或引用记录已损坏，无法编辑。')
  const nativeActions: Record<string, NativeAction> = {}
  for (const {botId,runSettings} of tasks) {
    if (runSettings?.extensionIds?.length)
      nativeActions[botId] = {extensionIds:runSettings.extensionIds,labels:runSettings.extensionLabels}
  }
  const files = db.all<{ id: string; scope: string }>(`SELECT a.id,a.scope FROM message_attachments ma JOIN attachments a ON a.id=ma.attachmentId
    WHERE ma.messageId=? ORDER BY a.rowid`,messageId)
  const attachmentIds = files.filter(a => !a.scope.startsWith('crop:')).map(a => a.id)
  const imageIds = meta?.imageIds ?? files.filter(a => a.scope.startsWith('crop:')).map(a => a.id)
  const mentionedBotIds = meta?.mentionedBotIds ?? (original.kind === 'group' && tasks.some(t => t.runSettings?.guestMention) ? recipients : [])
  const edit = {messageId,imageIds,annotationSuffix:annotationSuffix(original.text,meta),
    createdAt:new Date(Math.max(Date.now(), (Date.parse(original.createdAt) || 0)+1)).toISOString()}
  let unlinked: string[] = []
  const result = ws.enqueueMessage({chatId,recipients,text:text.trim(),mentionedBotIds,attachmentIds,nativeActions}, {
    edit, before() { unlinked = rewind(ws,original,later) },
  })
  const closing = closeChatAcpSessions(ws.lifetime.signal,chatId)
  await Promise.all([closing,ws.attachments.discardSnapshots(unlinked)]).catch(error => {
    // The replacement has already been sent. Do not invite another submission.
    console.warn('Failed to clean up superseded chat resources',error)
  })
  return result
}
