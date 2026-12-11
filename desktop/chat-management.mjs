import { randomUUID } from 'node:crypto'
import { redact } from './native.mjs'
import { closeChatAcpSessions } from './adapters/acp-session-pool.mjs'

function nameOf(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 120 || /[\u0000-\u001f\u007f]/u.test(value.trim()))
    throw new Error('请输入 1 到 120 字的名称。')
  return redact(value.trim())
}

function exists(db, chatId) {
  if (typeof chatId !== 'string' || !db.get('SELECT 1 FROM chats WHERE id=?', chatId))
    throw new Error('聊天已不存在。')
}

export function requireSettledBotDelegations(workspace, chatIds, {includeWorkers = false} = {}) {
  const pending = workspace.db.get(`WITH selected(id) AS (SELECT value FROM json_each(?))
    SELECT 1 FROM bot_delegations d WHERE d.stopped=0 AND d.resumeTaskId IS NULL AND (
      d.sourceChatId IN (SELECT id FROM selected) OR (? AND EXISTS (
        SELECT 1 FROM bot_delegation_children c JOIN tasks t ON t.id=c.childTaskId
        WHERE c.delegationId=d.id AND t.chatId IN (SELECT id FROM selected)
      ))
    ) LIMIT 1`,JSON.stringify(chatIds),Number(includeWorkers))
  if (pending) throw new Error('请等待派工结果送达，或先停止派工。')
}

export function requireIdleChats(workspace, chatIds, options) {
  chatIds = [...chatIds,...workspace.db.all(`SELECT chatId FROM panel_side_chats WHERE parentId IN
    (SELECT value FROM json_each(?))`,JSON.stringify(chatIds)).map(row => row.chatId)]
  requireSettledBotDelegations(workspace,chatIds,options)
  const ids = new Set(chatIds)
  if (Array.from(workspace.threadEdits.values()).some(edit => ids.has(edit.chatId)) ||
      Array.from(workspace.lanes.keys()).some(lane => ids.has(lane.slice(0,lane.lastIndexOf('/')))) ||
      workspace.db.get(`SELECT 1 FROM tasks WHERE chatId IN (SELECT value FROM json_each(?))
        AND status IN ('queued','running','approval') LIMIT 1`, JSON.stringify(chatIds)))
    throw new Error('请等待聊天任务结束，或先停止任务。')
}

export function requireSection(db, sectionId) {
  if (sectionId !== null && (typeof sectionId !== 'string' || !db.get('SELECT 1 FROM chat_sections WHERE id=?', sectionId)))
    throw new Error('目标分区已不存在。')
}

// Callers include creation and placement in one transaction.
export function insertSection(db, value) {
  const name = nameOf(value)
  if (db.get('SELECT 1 FROM chat_sections WHERE name=? COLLATE NOCASE', name)) throw new Error('已有同名分区。')
  const sectionId = randomUUID()
  db.run('INSERT INTO chat_sections(id,name) VALUES(?,?)', sectionId, name)
  return sectionId
}

function move(db, chatId, sectionId) {
  requireSection(db, sectionId)
  db.run(`INSERT INTO chat_organization(chatId,sectionId) VALUES(?,?)
    ON CONFLICT(chatId) DO UPDATE SET sectionId=excluded.sectionId,pinned=0`, chatId, sectionId)
}

// Remove the selected message links first, then transfer ownership to surviving
// forks. The caller discards unreferenced snapshot directories only after commit.
export function releaseMessageAttachments(db, messageIds) {
  if (!messageIds.length) return []
  const ids = JSON.stringify(messageIds)
  db.run('DELETE FROM fork_attachments WHERE messageId IN (SELECT value FROM json_each(?))', ids)
  return releaseSnapshots(db, 'a.messageId IN (SELECT value FROM json_each(?))', ids)
}

function releaseSnapshots(db, condition, ...bindings) {
  const assets = db.all(`SELECT a.id,(
    SELECT f.messageId FROM fork_attachments f WHERE f.attachmentId=a.id ORDER BY f.rowid LIMIT 1
  ) AS survivor,EXISTS(SELECT 1 FROM native_fork_attachments n WHERE n.attachmentId=a.id) AS nativeOwner
    FROM attachments a WHERE ${condition}`, ...bindings)
  const unlinked = []
  for (const { id, survivor, nativeOwner } of assets) {
    if (survivor) {
      db.run(`UPDATE attachments SET scope=(CASE WHEN scope LIKE 'crop:%' THEN 'crop:' ELSE '' END)
        || (SELECT chatId FROM messages WHERE id=?),messageId=? WHERE id=?`, survivor, survivor, id)
      db.run('DELETE FROM fork_attachments WHERE messageId=? AND attachmentId=?', survivor, id)
    } else if (nativeOwner) {
      // This immutable file is still addressed by path in a native-only /fork
      // history. Empty scope is never a composer draft.
      db.run("UPDATE attachments SET scope='',messageId=NULL WHERE id=?", id)
    } else {
      db.run('DELETE FROM attachments WHERE id=?', id)
      unlinked.push(id)
    }
  }
  return unlinked
}

function deleteRecords(db, chatId) {
  const messages = 'SELECT id FROM messages WHERE chatId=?'
  db.run(`DELETE FROM fork_attachments WHERE messageId IN (${messages})`, chatId)
  db.run('DELETE FROM native_fork_attachments WHERE chatId=?', chatId)
  const unlinked = releaseSnapshots(db, `a.messageId IN (${messages}) OR (a.scope IN (?, ?, '') AND a.messageId IS NULL)`,
    chatId, chatId, 'crop:'+chatId)
  db.run('DELETE FROM chat_forks WHERE sourceChatId=? OR chatId=?', chatId, chatId)
  for (const table of ['fork_member_context','tasks','messages','group_delivery','threads','members','composer_settings','context_usage','token_metrics'])
    db.run('DELETE FROM ' + table + ' WHERE chatId=?', chatId)
  db.run('DELETE FROM chats WHERE id=?', chatId)
  return unlinked
}

export function closeArchivedTerminal(workspace,chatId) {
  if (!workspace.db.get('SELECT 1 FROM agent_terminal_chats WHERE chatId=?',chatId)) return
  workspace.panel.terminals.closeChat(chatId,{retainedOnly:true})
  workspace.closeWindowChatTerminals?.(chatId,{retainedOnly:true})
}

export async function manageChat(workspace, method, p) {
  const { db } = workspace
  const { chatId } = p
  if (method === 'createChatSection') {
    const sectionId = db.transaction(() => {
      if (chatId != null) exists(db, chatId)
      const id = insertSection(db, p.name)
      if (chatId != null) move(db, chatId, id)
      return id
    })
    workspace.notify()
    return sectionId
  }
  exists(db, chatId)
  switch (method) {
    case 'renameChat':
      db.transaction(() => {
        db.run('UPDATE chats SET name=? WHERE id=?', nameOf(p.name), chatId)
        db.run('DELETE FROM chat_title_requests WHERE chatId=?', chatId)
      })
      break
    case 'moveChatToSection':
      move(db, chatId, p.sectionId)
      break
    case 'setChatPinned':
    case 'setChatUnread':
    case 'setChatArchived': {
      const field = { setChatPinned: 'pinned', setChatUnread: 'unread', setChatArchived: 'archived' }[method]
      if (typeof p[field] !== 'boolean') throw new Error('聊天状态无效。')
      if (field === 'archived' && p.archived) requireIdleChats(workspace, [chatId])
      db.run(`INSERT INTO chat_organization(chatId,${field}) VALUES(?,?)
        ON CONFLICT(chatId) DO UPDATE SET ${field}=excluded.${field}`, chatId, Number(p[field]))
      if (field === 'archived' && p.archived) closeArchivedTerminal(workspace,chatId)
      break
    }
    case 'deleteChat': {
      requireIdleChats(workspace, [chatId], {includeWorkers:true})
      const children = db.all('SELECT chatId FROM panel_side_chats WHERE parentId=?',chatId).map(row => row.chatId)
      const allIds = [...children,chatId]
      const removed = db.transaction(() => allIds.flatMap(id => deleteRecords(db,id)))
      workspace.notify()
      workspace.panel.terminals.closeChat(chatId)
      workspace.closeWindowChatTerminals?.(chatId)
      await Promise.all([...allIds.map(id => closeChatAcpSessions(workspace.lifetime.signal,id)), workspace.attachments.discardSnapshots(removed)])
      return
    }
    default: throw new Error('未知的聊天操作。')
  }
  workspace.notify()
}
