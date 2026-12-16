import type { ClaudeTerminalRecord } from '../desktop/adapters/claude-terminal-transcript.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Database } from '../desktop/database.mts'
import { chatText, requireChat } from '../desktop/chat-transfer.mts'
import { importClaudeTerminalMessages } from '../desktop/claude-terminal-messages.mts'

test('a terminal transcript remains one ordered conversation across replay, backfill and restart', async t => {
  const root = await mkdtemp(join(tmpdir(),'bt-terminal-history-'))
  let db = new Database(root)
  t.after(async () => { db.db.close(); await rm(root,{recursive:true,force:true}) })
  const scope = {chatId:'source',botId:'bot',accountId:'account',threadId:randomUUID(),historical:true,attachmentsDir:join(root,'attachments')}
  const at = (second: number) => new Date(Date.UTC(2026,0,1,0,0,second)).toISOString()
  db.run('INSERT INTO accounts VALUES(?,?,?,?,?)','account','claude','gateway:test','{}','')
  db.run("INSERT INTO bots(id,accountId,name,cwd) VALUES('bot','account','远程伙伴','/project')")
  db.run("INSERT INTO chats VALUES('source','direct','会话',?)",at(10))
  db.run("INSERT INTO members VALUES('source','bot')")
  db.run('INSERT INTO threads VALUES(?,?,?,?,?)',scope.chatId,scope.botId,scope.accountId,scope.threadId,'/project')
  for (const [second, text] of [[1,'聊天开场'],[10,'回到聊天']] as const) {
    db.run("INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients) VALUES(?,'source','user','我',?,?,'[]')",randomUUID(),text,at(second))
  }
  const row = (role: ClaudeTerminalRecord['role'],text: string,second: number,extra?: { messageId: string; blockIndex: number; }) => ({uuid:randomUUID(),role,text,timestamp:at(second),...extra})
  const records = [row('user','同一个问题',2),
    row('assistant','第一段',3,{messageId:'msg_one',blockIndex:0}),
    row('assistant','第二段',3,{messageId:'msg_one',blockIndex:1}),
    row('user','同一个问题',4),row('assistant','不同的回复',5)]
  const apply = (items: ClaudeTerminalRecord[],binding=scope) => db.transaction(()=>importClaudeTerminalMessages(db,binding,items))
  apply(records.slice(0,2))
  apply(records)
  const texts = ['聊天开场','同一个问题','第一段\n\n第二段','同一个问题','不同的回复','回到聊天']
  const rows = db.snapshot().messages
  assert.deepEqual(rows.map(m=>m.text),texts)
  assert.deepEqual(rows.map(m=>m.author),['user','user','bot','user','bot','user'])
  assert.equal(rows[2]!.name,'远程伙伴')
  assert.equal(rows[2]!.botId,'bot')
  assert.equal(rows[1]!.createdAt,at(2))
  assert.deepEqual(rows[1]!.recipients,['bot'])
  assert.equal(db.get("SELECT updatedAt FROM chats WHERE id='source'")!.updatedAt,at(10))
  assert.equal(db.get('SELECT COUNT(*) AS n FROM tasks')!.n,0)
  db.db.close()
  db = new Database(root)
  assert.equal(apply(records),0)
  assert.deepEqual(db.snapshot().messages.map(m=>m.id),rows.map(m=>m.id))
  const exported = chatText(db,requireChat(db,'source'),'text')
  assert.ok(exported.indexOf('第二段') < exported.indexOf('回到聊天'))
  assert.equal(exported.split('同一个问题').length-1,2)
  apply([row('user','授权已变化',11)],{...scope,accountId:'other'})
  assert.deepEqual(db.snapshot().messages.map(m=>m.text),texts)
})

test('inline terminal images and PDFs become scoped local chat attachments once', async t => {
  const { AttachmentStore } = await import('../desktop/attachments.mts')
  const { readFile } = await import('node:fs/promises')
  const root = await mkdtemp(join(tmpdir(),'bt-terminal-image-'))
  const db = new Database(root), store = new AttachmentStore(root,db)
  t.after(async () => { db.db.close(); await rm(root,{recursive:true,force:true}) })
  db.run("INSERT INTO accounts VALUES('a','claude','gateway:fixture','{}','')")
  db.run("INSERT INTO bots(id,accountId,name,cwd) VALUES('b','a','Bot','/project')")
  db.run("INSERT INTO chats VALUES('c','direct','chat','2026-01-01')")
  db.run("INSERT INTO members VALUES('c','b')")
  const threadId = randomUUID(), scope = {chatId:'c',botId:'b',accountId:'a',threadId,historical:false,attachmentsDir:store.dir}
  db.run("INSERT INTO threads VALUES('c','b','a',?,'/project')",threadId)
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6ZasAAAAASUVORK5CYII='
  const pdf = Buffer.from('%PDF-1.7\nfixture\n%%EOF\n').toString('base64')
  const record: ClaudeTerminalRecord = {role:'user',uuid:randomUUID(),timestamp:new Date().toISOString(),text:'图里有什么？',
    documents:[{mediaType:'application/pdf',data:pdf}],
    images:[{mediaType:'image/png',data:png},{mediaType:'image/png',data:Buffer.from('plain text').toString('base64')}]}
  db.transaction(()=>importClaudeTerminalMessages(db,scope,[record,record]))
  const [message] = db.snapshot().messages
  assert.equal(message!.attachments.length,2)
  const document = message!.attachments.find(f=>f.name.endsWith('.pdf'))!
  assert.deepEqual(await readFile(join(store.dir,document.id,document.name)),Buffer.from(pdf,'base64'))
  const file = message!.attachments[0]!
  assert.deepEqual(await readFile(join(store.dir,file.id,file.name)),Buffer.from(png,'base64'))
  assert.equal(store.visible('c',file.id)?.messageId,message!.id)
  assert.ok(!store.visible('other',file.id))
  assert.ok(!JSON.stringify(message).includes(png))
})
