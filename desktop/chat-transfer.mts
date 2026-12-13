import type { Database } from './database.mts'
import type { ChatRow } from './rows.mts'

export function requireChat(db: Database, id: string) {
  const chat = typeof id === 'string' && db.get<Pick<ChatRow, 'id' | 'name' | 'kind'>>('SELECT id,name,kind FROM chats WHERE id=?', id)
  if (!chat) throw new Error('此聊天已不存在，或属于另一台设备。')
  return chat
}

export function chatText(db: Database, chat: Pick<ChatRow, "id" | "name" | "kind">, format: string) {
  if (format === 'link') return 'boteam://chat/' + chat.id
  if (format === 'id') return chat.id
  if (format === 'name') return chat.name
  if (format !== 'text') throw new Error('请选择要复制的内容。')
  const files = new Map<string, string[]>()
  for (const { messageId, name } of db.all<{ messageId: string; name: string }>(
    `SELECT ma.messageId,a.name FROM messages m JOIN message_attachments ma ON ma.messageId=m.id
     JOIN attachments a ON a.id=ma.attachmentId WHERE m.chatId=? ORDER BY a.rowid`, chat.id)) {
    if (!files.has(messageId)) files.set(messageId, [])
    files.get(messageId)!.push(name)
  }
  const parts = ['# ' + chat.name.replaceAll(/\s+/g, ' ')]
  const messages = db.all<{ id: string; author: string; name: string; text: string; recipients: string; replyToMessageId: string | null }>(
    'SELECT id,author,name,text,recipients,replyToMessageId FROM message_timeline WHERE chatId=? ORDER BY position,atPosition,arrival', chat.id)
  const byId = new Map(messages.map(m => [m.id, m]))
  const recipientNames = new Map(chat.kind === 'group' ? db.all<{ id: string; name: string }>(
    `SELECT DISTINCT b.id,b.name FROM messages m JOIN json_each(m.recipients) r JOIN bots b ON b.id=r.value
     WHERE m.chatId=?`, chat.id).map(b => [b.id, b.name]) : [])
  const role = (m: typeof messages[number]) => m.author === 'user' ? '用户' : (m.author === 'bot' && chat.kind !== 'agent' ? 'Bot · ' : '') + m.name.replaceAll(/\s+/g, ' ')
  for (const m of messages) {
    const attachments = files.get(m.id)
    if (!m.text && !attachments) continue
    parts.push('## ' + role(m))
    if (chat.kind === 'group') {
      const names = (JSON.parse(m.recipients) as string[]).map(id => '@' + (recipientNames.get(id) || '已移除成员'))
      if (names.length) parts.push('发送给 ' + names.join('、'))
    }
    const quote = m.replyToMessageId && byId.get(m.replyToMessageId)
    if (quote) {
      const quoted = [role(quote), quote.text, ...(files.get(quote.id) || [])].filter(Boolean).join('\n')
      parts.push(quoted.split('\n').map(line => '> ' + line).join('\n'))
    }
    if (m.text) parts.push(m.text)
    if (attachments) parts.push('附件\n\n' + attachments.map(name => '- ' + name).join('\n'))
  }
  return parts.join('\n\n') + '\n'
}
