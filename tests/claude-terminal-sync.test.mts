import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { Database } from '../desktop/database.mts'
import { ClaudeTerminalSync } from '../desktop/claude-terminal-sync.mts'

async function fixture(t: TestContext) {
  const root=await realpath(await mkdtemp(join(tmpdir(),'bt-terminal-sync-')))
  const cwd=join(root,'project'), profile=join(root,'claude'), threadId=randomUUID()
  const logs=join(profile,'projects',cwd.replace(/[^a-zA-Z0-9]/g,'-')), file=join(logs,threadId+'.jsonl')
  await Promise.all([mkdir(cwd),mkdir(logs,{recursive:true})])
  await writeFile(file,'')
  const db=new Database(root)
  db.run("INSERT INTO accounts(id,provider,identity,info) VALUES ('account','claude','gateway:account',?)",JSON.stringify({source:profile}))
  db.run("INSERT INTO bots(id,accountId,name,cwd) VALUES('bot','account','Claude',?)",cwd)
  db.run("INSERT INTO chats VALUES ('chat','direct','Chat',?),('terminal','direct','Terminal',?)",new Date().toISOString(),new Date().toISOString())
  db.run("INSERT INTO members VALUES ('chat','bot'),('terminal','bot')")
  db.run("INSERT INTO threads VALUES('chat','bot','account',?,?)",threadId,cwd)
  db.run("INSERT INTO agent_terminal_chats(chatId,permission,sourceChatId,sourceThreadId) VALUES('terminal','ask','chat',?)",threadId)
  const workspace={db,root,closed:false,attachments:{dir:join(root,'attachments')},threadEdits:new Map<string, import('../desktop/workspace-types.mts').ThreadEdit>(),notify:()=>{}}
  let service=new ClaudeTerminalSync(workspace)
  const restart=async ()=>{
    await service.close()
    workspace.threadEdits.clear()
    service=new ClaudeTerminalSync(workspace)
    service.recover()
  }
  const hold={chatId:'chat',botId:'bot',accountId:'account',terminalChatId:'terminal'}
  const start=()=>service.start('terminal',hold,()=>{})
  t.after(async()=>{await service.close();db.db.close();await rm(root,{force:true,recursive:true})})
  const record=(text: string,entrypoint: string | null='cli')=>JSON.stringify({type:'user',uuid:randomUUID(),sessionId:threadId,entrypoint,cwd,
    isSidechain:false,timestamp:new Date().toISOString(),message:{role:'user',content:text}})+'\n'
  const messages=()=>db.all("SELECT text FROM messages WHERE chatId='chat' ORDER BY rowid").map(m=>m.text)
  const idle=async()=>{
    for(let n=0;n<100 && workspace.threadEdits.size;n++) await delay(25)
    assert.equal(workspace.threadEdits.size,0)
  }
  return {db,file,restart,start,messages,record,idle}
}

test('old linked terminals backfill only explicit interactive records and survive two restarts',async t=>{
  const {db,file,restart,messages,record,idle}=await fixture(t)
  const native=record('Primary TUI line')
  await writeFile(file,record('Original BoTeam prompt','sdk-cli')+native+native+record('Unknown writer',null))
  await restart()
  await idle()
  assert.deepEqual(messages(),['Primary TUI line'])
  assert.equal(db.get("SELECT transcriptChecked FROM agent_terminal_chats WHERE chatId='terminal'")!.transcriptChecked,1)
  await restart()
  await idle()
  assert.deepEqual(messages(),['Primary TUI line'])
})

test('the startup recovery cursor admits only complete terminal-window records and skips intervening chat turns',async t=>{
  const {file,restart,start,messages,record,idle}=await fixture(t)
  await writeFile(file,record('Prior turn','sdk-cli')+'{"incomplete":')
  await start()
  // This prefix predates the PTY writer and must not become a user message.
  await appendFile(file,'true}\n'+record('UTF-8 用户消息')+record('New SDK line','sdk-cli')+record('Unknown writer during shutdown',null))
  await restart()
  await idle()
  assert.deepEqual(messages(),['UTF-8 用户消息'])
  await appendFile(file,record('Between two terminal windows','sdk-cli'))
  const end=await start()
  await appendFile(file,record('Next terminal window'))
  await end()
  assert.deepEqual(messages(),['UTF-8 用户消息','Next terminal window'])
})

test('a replaced log replays confirmed interactive records while a changed account never contributes rows',async t=>{
  const {db,file,restart,start,messages,record,idle}=await fixture(t)
  await start()
  await rename(file,file+'.old')
  await writeFile(file,record('Rotated TUI')+record('Ambiguous old bytes',null)+record('Ordinary chat','sdk-cli'))
  await restart()
  await idle()
  assert.deepEqual(messages(),['Rotated TUI'])
  await start()
  await appendFile(file,record('Account changed'))
  db.run("UPDATE bots SET accountId='other' WHERE id='bot'")
  await restart()
  await idle()
  assert.deepEqual(messages(),['Rotated TUI'])
})

test('a truncate and regrow at the same inode only accepts marked historical rows, then tails subsequent appends',async t=>{
  const {file,start,messages,record}=await fixture(t)
  await writeFile(file,record('Old SDK prompt','sdk-cli'))
  const end=await start()
  await writeFile(file,record('Recovered TUI')+record('Ambiguous replacement',null))
  for(let n=0;n<100 && !messages().length;n++) await delay(25)
  assert.deepEqual(messages(),['Recovered TUI'])
  await appendFile(file,record('New append on older CLI',null))
  await end()
  assert.deepEqual(messages(),['Recovered TUI','New append on older CLI'])
})

test('an unavailable log releases the finished writer and retries its saved tail on reopening',async t=>{
  const {db,file,start,restart,idle,record,messages}=await fixture(t)
  const finish=await start()
  await appendFile(file,record('Before the file moved'))
  await rename(file,file+'.unavailable')
  await finish()
  assert.ok(db.get("SELECT cursor FROM claude_terminal_sync WHERE terminalChatId='terminal'"))
  await restart()
  await idle()
  assert.ok(db.get("SELECT cursor FROM claude_terminal_sync WHERE terminalChatId='terminal'"))
  await assert.rejects(start(),/上次终端/)
  await rename(file+'.unavailable',file)
  // A different writer after the previous terminal exit must remain unimported.
  await appendFile(file,record('Uncertain writer',null))
  const finishNext=await start()
  assert.deepEqual(messages(),['Before the file moved'])
  await finishNext()
  assert.equal(db.get("SELECT cursor FROM claude_terminal_sync WHERE terminalChatId='terminal'"),undefined)
})
