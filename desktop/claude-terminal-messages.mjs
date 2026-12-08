import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { imageType } from './attachments.mjs'
import { redact } from './native.mjs'

const extensions = {'image/png':'png','image/jpeg':'jpg','image/webp':'webp','image/gif':'gif','application/pdf':'pdf'}

function saveAttachments(db, directory, chatId, messageId, files) {
  let budget = 64 * 1024 * 1024
  for (const [index,file] of files.slice(0,32).entries()) {
    if (!Object.hasOwn(extensions,file.mediaType) || typeof file.data !== 'string' ||
        file.data.length > 4 * Math.ceil(Math.min(budget,32 * 1024 * 1024) / 3)) continue
    const bytes = Buffer.from(file.data,'base64')
    const isPdf = file.mediaType === 'application/pdf'
    if (bytes.length > budget || (isPdf ? bytes.toString('ascii',0,5) !== '%PDF-' : imageType(bytes) !== file.mediaType)) continue
    const id = randomUUID(), folder = join(directory,id)
    const name = (isPdf ? '终端文档-' : '终端图片-') + (index+1) + '.' + extensions[file.mediaType]
    mkdirSync(folder,{mode:0o700})
    try {
      writeFileSync(join(folder,name),bytes,{flag:'wx',mode:0o400})
      db.run("INSERT INTO attachments(id,scope,name,size,kind,messageId) VALUES(?,?,?,?,'file',?)",
        id,chatId,name,bytes.length,messageId)
    } catch (error) {
      rmSync(folder,{recursive:true,force:true})
      throw error
    }
    budget -= bytes.length
  }
}

// Called inside the same SQLite transaction that advances the native transcript cursor.
export function importClaudeTerminalMessages(db, {chatId, botId, accountId, threadId, historical, attachmentsDir}, records) {
  if (!records.length) return 0
  const owner = db.get(`SELECT b.name FROM threads t
    JOIN members m ON m.chatId=t.chatId AND m.botId=t.botId
    JOIN bots b ON b.id=m.botId AND b.accountId=t.accountId
    JOIN accounts a ON a.id=b.accountId AND a.provider='claude'
    JOIN chats c ON c.id=m.chatId AND c.kind='direct'
    WHERE t.chatId=? AND t.botId=? AND t.accountId=? AND t.threadId=?`,chatId,botId,accountId,threadId)
  if (!owner) return 0
  let changed = 0, latest = ''
  for (const record of records) {
    const user = record.role === 'user'
    const key = !user && record.messageId ? ['reply',record.messageId] : [record.role,record.uuid]
    const id = 'terminal-' + createHash('sha256').update(JSON.stringify([chatId,botId,accountId,threadId,...key])).digest('hex')
    const prior = db.get('SELECT terminalParts FROM messages WHERE id=?',id)
    const parts = prior ? JSON.parse(prior.terminalParts) : []
    if (prior && (!record.messageId || parts.some(part=>part.id===record.uuid))) continue
    const part = {id:record.uuid, text:redact(record.text)}
    if (Number.isInteger(record.blockIndex)) part.index = record.blockIndex
    parts.push(part)
    if (parts.length > 1 && parts.every(p=>Number.isInteger(p.index))) parts.sort((a,b)=>a.index-b.index)
    const text = parts.map(p=>p.text).join('\n\n')
    // Only replies split across native JSONL frames need a persistent list of blocks.
    const saved = JSON.stringify(!user && record.messageId ? parts : [])
    if (prior) {
      db.run('UPDATE messages SET text=?,terminalParts=? WHERE id=?',text,saved,id)
    } else {
      const before = historical && db.get(`SELECT id FROM messages WHERE chatId=?
        AND terminalParts IS NULL AND createdAt>? ORDER BY rowid LIMIT 1`,chatId,record.timestamp)
      db.run(`INSERT INTO messages(id,chatId,botId,author,name,text,createdAt,recipients,nativeThreadId,terminalParts,terminalBefore)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`,id,chatId,user ? null : botId,user ? 'user' : 'bot',user ? '我' : owner.name,
        text,record.timestamp,user ? JSON.stringify([botId]) : '[]',threadId,saved,before?.id ?? null)
      if (user && attachmentsDir && (record.images || record.documents))
        saveAttachments(db,attachmentsDir,chatId,id,[...(record.images || []),...(record.documents || [])])
    }
    if (record.timestamp > latest) latest = record.timestamp
    changed++
  }
  if (changed) db.run('UPDATE chats SET updatedAt=max(updatedAt,?) WHERE id=?',latest,chatId)
  return changed
}
